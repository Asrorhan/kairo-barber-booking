import { Prisma } from "@prisma/client";
import { prisma } from "../../config/db.js";
import { localToUtc, utcToLocalParts } from "../../utils/timezone.js";
import { checkAvailability } from "../availability/availability.service.js";

export class BookingError extends Error {
  constructor(
    public code:
      | "INVALID_SERVICES"
      | "SLOT_UNAVAILABLE"
      | "OUT_OF_HOURS"
      | "DAY_OFF"
      | "OUT_OF_HORIZON"
      | "NOT_FOUND"
      | "CANNOT_MODIFY",
    message: string
  ) {
    super(message);
    this.name = "BookingError";
  }
}

/** Creates an appointment atomically with flexible duration/group count and reminder job. */
export async function createBooking(params: {
  barberId: string;
  customerId: string;
  serviceIds: string[];
  dateStr: string;               // "YYYY-MM-DD" in barber's local timezone
  startTimeStr: string;          // "HH:mm" in barber's local timezone
  source: "telegram" | "manual" | "out_of_hours_approved";
  clientCount?: number;          // e.g., 2 if client books for himself + friend
  customDurationMinutes?: number; // Manual override (e.g., 90-120 min for house calls)
  customPrice?: number;          // Optional manual price override
  notes?: string;
}) {
  const {
    barberId,
    customerId,
    serviceIds,
    dateStr,
    startTimeStr,
    source,
    clientCount = 1,
    customDurationMinutes,
    customPrice,
    notes,
  } = params;

  if (!serviceIds || serviceIds.length === 0) {
    throw new BookingError("INVALID_SERVICES", "At least one service must be selected.");
  }

  const safeClientCount = Math.max(1, Math.min(10, Math.floor(clientCount)));

  const barber = await prisma.barber.findUniqueOrThrow({ where: { id: barberId } });
  const customer = await prisma.customer.findUniqueOrThrow({ where: { id: customerId } });

  const services = await prisma.service.findMany({
    where: {
      id: { in: serviceIds },
      barberId,
      isActive: true,
    },
  });

  if (services.length !== serviceIds.length) {
    throw new BookingError("INVALID_SERVICES", "One or more selected services are invalid.");
  }

  const baseDuration = services.reduce((sum, s) => sum + s.durationMinutes, 0) * safeClientCount;
  const basePrice = services.reduce((sum, s) => sum + Number(s.price), 0) * safeClientCount;

  // Use custom duration/price if provided (e.g., manual house-call booking), otherwise calculated total
  const totalDurationMinutes =
    customDurationMinutes && customDurationMinutes > 0 ? customDurationMinutes : baseDuration;
  const totalPrice =
    customPrice !== undefined && customPrice >= 0 ? customPrice : basePrice;

  if (source === "telegram") {
    const availability = await checkAvailability({
      barberId,
      dateStr,
      durationMinutes: totalDurationMinutes,
      preferredTime: startTimeStr,
    });

    if (availability.status !== "available") {
      const codeMap: Record<string, BookingError["code"]> = {
        out_of_hours: "OUT_OF_HOURS",
        day_off: "DAY_OFF",
        out_of_horizon: "OUT_OF_HORIZON",
        unavailable_slot: "SLOT_UNAVAILABLE",
      };
      throw new BookingError(
        codeMap[availability.status] || "SLOT_UNAVAILABLE",
        `Requested slot ${dateStr} ${startTimeStr} is ${availability.status}.`
      );
    }
  }

  const startUtc = localToUtc(dateStr, startTimeStr, barber.timezone);
  const endUtc = new Date(startUtc.getTime() + totalDurationMinutes * 60 * 1000);

  const reminderTime = new Date(
    startUtc.getTime() - barber.reminderMinutesBefore * 60 * 1000
  );
  const shouldScheduleReminder = reminderTime.getTime() > Date.now() + 5 * 60 * 1000;

  const getLocalizedServiceName = (s: (typeof services)[number]) => {
    const baseName =
      customer.preferredLanguage === "ru"
        ? s.nameRu
        : customer.preferredLanguage === "uz"
        ? s.nameUz
        : s.nameEn;
    return safeClientCount > 1 ? `${baseName} (x${safeClientCount})` : baseName;
  };

  try {
    return await prisma.$transaction(async (tx) => {
      const appointment = await tx.appointment.create({
        data: {
          barberId,
          customerId,
          startTime: startUtc,
          endTime: endUtc,
          totalDurationMinutes,
          totalPrice: new Prisma.Decimal(totalPrice.toFixed(2)),
          status: "confirmed",
          source,
          notes,
          appointmentServices: {
            create: services.map((s) => ({
              serviceId: s.id,
              serviceNameSnapshot: getLocalizedServiceName(s),
              durationMinutesSnapshot: s.durationMinutes * safeClientCount,
              priceSnapshot: new Prisma.Decimal((Number(s.price) * safeClientCount).toFixed(2)),
            })),
          },
          ...(shouldScheduleReminder
            ? {
                reminderJob: {
                  create: {
                    barberId,
                    customerId,
                    scheduledFor: reminderTime,
                    status: "pending",
                  },
                },
              }
            : {}),
        },
        include: {
          appointmentServices: true,
          customer: true,
        },
      });

      return appointment;
    });
  } catch (err: any) {
    if (err?.code === "P2004" || err?.message?.includes("no_overlapping_appointments") || err?.code === "23P01") {
      throw new BookingError(
        "SLOT_UNAVAILABLE",
        "This time slot was just booked by someone else."
      );
    }
    throw err;
  }
}

/** Cancels an active appointment and its pending reminder job. */
export async function cancelBooking(params: {
  barberId: string;
  appointmentId: string;
  customerId?: string;
}) {
  const { barberId, appointmentId, customerId } = params;

  const appointment = await prisma.appointment.findFirst({
    where: {
      id: appointmentId,
      barberId,
      ...(customerId ? { customerId } : {}),
    },
    include: { customer: true, appointmentServices: true },
  });

  if (!appointment) {
    throw new BookingError("NOT_FOUND", "Appointment not found.");
  }

  if (appointment.status !== "confirmed") {
    throw new BookingError("CANNOT_MODIFY", "Only confirmed appointments can be cancelled.");
  }

  return prisma.$transaction(async (tx) => {
    const updated = await tx.appointment.update({
      where: { id: appointment.id },
      data: { status: "cancelled" },
      include: { customer: true, appointmentServices: true },
    });

    await tx.reminderJob.updateMany({
      where: { appointmentId: appointment.id, status: "pending" },
      data: { status: "cancelled" },
    });

    return updated;
  });
}

/** Reschedules an active appointment to a new date/time atomically. */
export async function rescheduleBooking(params: {
  barberId: string;
  appointmentId: string;
  newDateStr: string;
  newStartTimeStr: string;
  customerId?: string;
}) {
  const { barberId, appointmentId, newDateStr, newStartTimeStr, customerId } = params;

  const barber = await prisma.barber.findUniqueOrThrow({ where: { id: barberId } });
  const appointment = await prisma.appointment.findFirst({
    where: {
      id: appointmentId,
      barberId,
      ...(customerId ? { customerId } : {}),
    },
    include: { customer: true, appointmentServices: true },
  });

  if (!appointment) {
    throw new BookingError("NOT_FOUND", "Appointment not found.");
  }

  if (appointment.status !== "confirmed") {
    throw new BookingError("CANNOT_MODIFY", "Only confirmed appointments can be rescheduled.");
  }

  const availability = await checkAvailability({
    barberId,
    dateStr: newDateStr,
    durationMinutes: appointment.totalDurationMinutes,
    preferredTime: newStartTimeStr,
    excludeAppointmentId: appointment.id,
  });

  if (availability.status !== "available") {
    throw new BookingError(
      "SLOT_UNAVAILABLE",
      `New slot ${newDateStr} ${newStartTimeStr} is ${availability.status}.`
    );
  }

  const newStartUtc = localToUtc(newDateStr, newStartTimeStr, barber.timezone);
  const newEndUtc = new Date(
    newStartUtc.getTime() + appointment.totalDurationMinutes * 60 * 1000
  );
  const newReminderTime = new Date(
    newStartUtc.getTime() - barber.reminderMinutesBefore * 60 * 1000
  );

  try {
    return await prisma.$transaction(async (tx) => {
      const updated = await tx.appointment.update({
        where: { id: appointment.id },
        data: {
          startTime: newStartUtc,
          endTime: newEndUtc,
        },
        include: { customer: true, appointmentServices: true },
      });

      await tx.reminderJob.deleteMany({
        where: { appointmentId: appointment.id },
      });

      if (newReminderTime.getTime() > Date.now() + 5 * 60 * 1000) {
        await tx.reminderJob.create({
          data: {
            appointmentId: appointment.id,
            barberId,
            customerId: appointment.customerId,
            scheduledFor: newReminderTime,
            status: "pending",
          },
        });
      }

      return updated;
    });
  } catch (err: any) {
    if (err?.message?.includes("no_overlapping_appointments") || err?.code === "23P01") {
      throw new BookingError("SLOT_UNAVAILABLE", "The new slot was just booked by someone else.");
    }
    throw err;
  }
}

/** Returns upcoming confirmed appointments for a customer. */
export async function getUpcomingCustomerBookings(barberId: string, customerId: string) {
  const barber = await prisma.barber.findUniqueOrThrow({ where: { id: barberId } });
  const appointments = await prisma.appointment.findMany({
    where: {
      barberId,
      customerId,
      status: "confirmed",
      startTime: { gte: new Date(Date.now() - 15 * 60 * 1000) },
    },
    include: { appointmentServices: true },
    orderBy: { startTime: "asc" },
  });

  return appointments.map((apt) => {
    const startLocal = utcToLocalParts(apt.startTime, barber.timezone);
    const endLocal = utcToLocalParts(apt.endTime, barber.timezone);
    return {
      ...apt,
      localDate: startLocal.dateStr,
      localStartTime: startLocal.timeStr,
      localEndTime: endLocal.timeStr,
    };
  });
}