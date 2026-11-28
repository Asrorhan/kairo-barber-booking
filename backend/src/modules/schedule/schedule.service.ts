import { prisma } from "../../config/db.js";
import { localToUtc, utcToLocalParts } from "../../utils/timezone.js";

/** Returns all appointments for a specific local date ("YYYY-MM-DD") for the admin dashboard. */
export async function getDailyAgenda(barberId: string, dateStr: string) {
  const barber = await prisma.barber.findUniqueOrThrow({ where: { id: barberId } });
  const dayStartUtc = localToUtc(dateStr, "00:00", barber.timezone);
  const dayEndUtc = localToUtc(dateStr, "23:59", barber.timezone);

  const [appointments, exceptions] = await Promise.all([
    prisma.appointment.findMany({
      where: {
        barberId,
        startTime: { lt: dayEndUtc },
        endTime: { gt: dayStartUtc },
      },
      include: {
        customer: true,
        appointmentServices: true,
      },
      orderBy: { startTime: "asc" },
    }),
    prisma.scheduleException.findMany({
      where: { barberId, exceptionDate: dateStr },
      orderBy: { createdAt: "asc" },
    }),
  ]);

  const formattedAppointments = appointments.map((apt) => {
    const s = utcToLocalParts(apt.startTime, barber.timezone);
    const e = utcToLocalParts(apt.endTime, barber.timezone);
    return {
      ...apt,
      localDate: s.dateStr,
      localStartTime: s.timeStr,
      localEndTime: e.timeStr,
    };
  });

  return {
    date: dateStr,
    timezone: barber.timezone,
    appointments: formattedAppointments,
    exceptions,
  };
}

/** Adds a schedule exception (day_off, blocked_period for university classes, custom_hours, or extra_hours). */
export async function addScheduleException(params: {
  barberId: string;
  exceptionDate: string; // "YYYY-MM-DD"
  type: "day_off" | "custom_hours" | "blocked_period" | "extra_hours";
  startTime?: string;    // "HH:mm"
  endTime?: string;      // "HH:mm"
  reason?: string;
}) {
  return prisma.scheduleException.create({
    data: {
      barberId: params.barberId,
      exceptionDate: params.exceptionDate,
      type: params.type,
      startTime: params.startTime,
      endTime: params.endTime,
      reason: params.reason,
    },
  });
}

/** Removes a schedule exception by ID. */
export async function removeScheduleException(barberId: string, exceptionId: string) {
  return prisma.scheduleException.deleteMany({
    where: { id: exceptionId, barberId },
  });
}