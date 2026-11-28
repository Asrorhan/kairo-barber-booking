import { prisma } from "../../config/db.js";
import {
  localToUtc,
  utcToLocalParts,
  timeToMinutes,
  minutesToTime,
} from "../../utils/timezone.js";

export interface TimeInterval {
  start: number; // minutes since midnight (e.g., 600 = "10:00")
  end: number;   // minutes since midnight (e.g., 1320 = "22:00")
}

export interface AvailabilityResult {
  date: string;
  durationMinutes: number;
  status: "available" | "unavailable_slot" | "out_of_hours" | "day_off" | "out_of_horizon";
  requestedTime?: string;
  closestBefore?: string | null;
  closestAfter?: string | null;
  freeIntervals: { start: string; end: string }[];
  suggestedSlots: string[];
}

/** Subtracts busy intervals from base working intervals using half-open [start, end) math. */
export function subtractIntervals(base: TimeInterval[], busy: TimeInterval[]): TimeInterval[] {
  let result = [...base];

  for (const b of busy) {
    const next: TimeInterval[] = [];
    for (const r of result) {
      if (b.end <= r.start || b.start >= r.end) {
        next.push(r);
      } else {
        if (b.start > r.start) {
          next.push({ start: r.start, end: b.start });
        }
        if (b.end < r.end) {
          next.push({ start: b.end, end: r.end });
        }
      }
    }
    result = next;
  }

  return result.filter((i) => i.end > i.start).sort((a, b) => a.start - b.start);
}

/** Calculates available intervals and checks a specific requested time for a barber. */
export async function checkAvailability(params: {
  barberId: string;
  dateStr: string;         // "YYYY-MM-DD" in barber's local timezone
  durationMinutes: number;
  preferredTime?: string;  // Optional "HH:mm"
  excludeAppointmentId?: string; // Used when rescheduling an existing booking
}): Promise<AvailabilityResult> {
  const { barberId, dateStr, durationMinutes, preferredTime, excludeAppointmentId } = params;

  const barber = await prisma.barber.findUniqueOrThrow({ where: { id: barberId } });
  const tz = barber.timezone;

  const now = new Date();
  const nowLocal = utcToLocalParts(now, tz);

  // 1. Validate booking horizon (today .. today + maxBookingDays)
  const todayUtc = new Date(`${nowLocal.dateStr}T00:00:00Z`);
  const targetUtc = new Date(`${dateStr}T00:00:00Z`);
  const diffDays = Math.round((targetUtc.getTime() - todayUtc.getTime()) / (1000 * 60 * 60 * 24));

  if (diffDays < 0 || diffDays > barber.maxBookingDays) {
    return {
      date: dateStr,
      durationMinutes,
      status: "out_of_horizon",
      requestedTime: preferredTime,
      freeIntervals: [],
      suggestedSlots: [],
    };
  }

  // 2. Load schedule exceptions & weekly template
  const exceptions = await prisma.scheduleException.findMany({
    where: { barberId, exceptionDate: dateStr },
  });

  if (exceptions.some((e) => e.type === "day_off")) {
    return {
      date: dateStr,
      durationMinutes,
      status: "day_off",
      requestedTime: preferredTime,
      freeIntervals: [],
      suggestedSlots: [],
    };
  }

  let baseIntervals: TimeInterval[] = [];
  const customHours = exceptions.filter((e) => e.type === "custom_hours" && e.startTime && e.endTime);

  if (customHours.length > 0) {
    baseIntervals = customHours.map((e) => ({
      start: timeToMinutes(e.startTime!),
      end: timeToMinutes(e.endTime!),
    }));
  } else {
    const [, , ] = dateStr.split("-");
    const dayOfWeek = targetUtc.getUTCDay();
    const regular = await prisma.workingHour.findUnique({
      where: { barberId_dayOfWeek: { barberId, dayOfWeek } },
    });

    if (regular && regular.isWorking) {
      baseIntervals.push({
        start: timeToMinutes(regular.startTime),
        end: timeToMinutes(regular.endTime),
      });
    }
  }

  // Add any extra working hours approved for this date
  for (const extra of exceptions.filter((e) => e.type === "extra_hours" && e.startTime && e.endTime)) {
    baseIntervals.push({
      start: timeToMinutes(extra.startTime!),
      end: timeToMinutes(extra.endTime!),
    });
  }

  if (baseIntervals.length === 0) {
    return {
      date: dateStr,
      durationMinutes,
      status: "day_off",
      requestedTime: preferredTime,
      freeIntervals: [],
      suggestedSlots: [],
    };
  }

  // 3. Collect busy intervals (existing appointments + blocked periods + min lead time)
  const dayStartUtc = localToUtc(dateStr, "00:00", tz);
  const dayEndUtc = localToUtc(dateStr, "23:59", tz);

  const appointments = await prisma.appointment.findMany({
    where: {
      barberId,
      status: { in: ["confirmed", "completed"] },
      startTime: { lt: dayEndUtc },
      endTime: { gt: dayStartUtc },
      ...(excludeAppointmentId ? { id: { not: excludeAppointmentId } } : {}),
    },
  });

  const busyIntervals: TimeInterval[] = appointments.map((apt) => {
    const s = utcToLocalParts(apt.startTime, tz);
    const e = utcToLocalParts(apt.endTime, tz);
    const startMin = s.dateStr < dateStr ? 0 : timeToMinutes(s.timeStr);
    const endMin = e.dateStr > dateStr ? 24 * 60 : timeToMinutes(e.timeStr);
    return { start: startMin, end: endMin };
  });

  for (const blocked of exceptions.filter((e) => e.type === "blocked_period" && e.startTime && e.endTime)) {
    busyIntervals.push({
      start: timeToMinutes(blocked.startTime!),
      end: timeToMinutes(blocked.endTime!),
    });
  }

  // Enforce minimum advance notice (e.g., 20 minutes from now) if booking for today
  if (diffDays === 0) {
    const earliestUtc = new Date(now.getTime() + barber.minLeadMinutes * 60 * 1000);
    const earliestLocal = utcToLocalParts(earliestUtc, tz);
    if (earliestLocal.dateStr > dateStr) {
      return {
        date: dateStr,
        durationMinutes,
        status: "unavailable_slot",
        requestedTime: preferredTime,
        freeIntervals: [],
        suggestedSlots: [],
      };
    }
    const rawMin = timeToMinutes(earliestLocal.timeStr);
    const roundedMin = Math.ceil(rawMin / 5) * 5; // round up to clean 5-min boundary
    busyIntervals.push({ start: 0, end: roundedMin });
  }

  const free = subtractIntervals(baseIntervals, busyIntervals);
  const formattedFree = free.map((f) => ({
    start: minutesToTime(f.start),
    end: minutesToTime(f.end),
  }));

  // Generate suggested start times across free intervals (every 30 mins + exact interval starts)
  const suggestedSlots: string[] = [];
  for (const interval of free) {
    if (interval.end - interval.start < durationMinutes) continue;
    suggestedSlots.push(minutesToTime(interval.start));
    const firstHalfHour = Math.ceil((interval.start + 1) / 30) * 30;
    for (let t = firstHalfHour; t + durationMinutes <= interval.end; t += 30) {
      const formatted = minutesToTime(t);
      if (!suggestedSlots.includes(formatted)) {
        suggestedSlots.push(formatted);
      }
    }
  }

  // 4. If no specific time was requested, return general free intervals
  if (!preferredTime) {
    return {
      date: dateStr,
      durationMinutes,
      status: suggestedSlots.length > 0 ? "available" : "unavailable_slot",
      freeIntervals: formattedFree,
      suggestedSlots: suggestedSlots.slice(0, 8),
    };
  }

  const reqStart = timeToMinutes(preferredTime);
  const reqEnd = reqStart + durationMinutes;

  // Check if outside regular working hours
  const withinBase = baseIntervals.some((b) => reqStart >= b.start && reqEnd <= b.end);
  if (!withinBase) {
    return {
      date: dateStr,
      durationMinutes,
      status: "out_of_hours",
      requestedTime: preferredTime,
      freeIntervals: formattedFree,
      suggestedSlots: suggestedSlots.slice(0, 4),
    };
  }

  // Check exact fit inside free intervals
  const exactFit = free.some((f) => reqStart >= f.start && reqEnd <= f.end);
  if (exactFit) {
    return {
      date: dateStr,
      durationMinutes,
      status: "available",
      requestedTime: preferredTime,
      freeIntervals: formattedFree,
      suggestedSlots: suggestedSlots.slice(0, 4),
    };
  }

  // 5. Find closest available start time BEFORE and AFTER requested time
  let closestBeforeMin: number | null = null;
  let closestAfterMin: number | null = null;

  for (const f of free) {
    // Latest start < reqStart where [start, start + duration] fits in f
    const maxStartBefore = Math.min(reqStart - 5, f.end - durationMinutes);
    if (maxStartBefore >= f.start) {
      if (closestBeforeMin === null || maxStartBefore > closestBeforeMin) {
        closestBeforeMin = maxStartBefore;
      }
    }

    // Earliest start > reqStart where [start, start + duration] fits in f
    const minStartAfter = Math.max(reqStart + 5, f.start);
    if (minStartAfter + durationMinutes <= f.end) {
      if (closestAfterMin === null || minStartAfter < closestAfterMin) {
        closestAfterMin = minStartAfter;
      }
    }
  }

  return {
    date: dateStr,
    durationMinutes,
    status: "unavailable_slot",
    requestedTime: preferredTime,
    closestBefore: closestBeforeMin !== null ? minutesToTime(closestBeforeMin) : null,
    closestAfter: closestAfterMin !== null ? minutesToTime(closestAfterMin) : null,
    freeIntervals: formattedFree,
    suggestedSlots: suggestedSlots.slice(0, 4),
  };
}