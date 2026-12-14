/**
 * When a poll group is due (spec 3.3). Ticks are aligned to the wall clock in the configured time
 * zone (a 30-minute group polls at :00 and :30), so a restart does not shift them; several missed
 * ticks run once. Time zones and DST come from Intl; no extra dependency.
 */

import type { BusinessHours, Schedule } from './mail-config.js';

export interface LocalTime { weekday: number; minutes: number; offsetMs: number }

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const formatters = new Map<string, Intl.DateTimeFormat>();

/** Weekday, minutes after local midnight and the zone's offset from UTC at `now`. */
export function localTime(now: Date, timeZone: string): LocalTime {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    formatters.set(timeZone, f);
  }
  const p: Record<string, string> = {};
  for (const part of f.formatToParts(now)) p[part.type] = part.value;
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  const offsetMs = asUtc - (now.getTime() - now.getUTCMilliseconds());
  return { weekday: WEEKDAYS[p.weekday], minutes: Number(p.hour) * 60 + Number(p.minute), offsetMs };
}

export function inBusinessHours(now: Date, timeZone: string, bh: BusinessHours): boolean {
  const t = localTime(now, timeZone);
  return bh.days.includes(t.weekday) && t.minutes >= bh.startMin && t.minutes < bh.endMin;
}

/** The index of the wall-clock slot `now` falls in (local time, so slots line up with :00 and :30). */
export function slotIndex(now: Date, timeZone: string, everyMs: number): number {
  return Math.floor((now.getTime() + localTime(now, timeZone).offsetMs) / everyMs);
}

export interface ScheduleMark {
  /** Slot of the last run */
  lastSlot: number | null;
  /** When it last ran (ISO) */
  lastRunAt: string | null;
}

/**
 * Due when a new slot has started since the last run, or (DST fall-back moves slots backwards)
 * a whole interval has passed. Outside its window a windowed schedule is never due; the first slot
 * after the window opens is, and catches up from the cursor.
 */
export function isDue(s: Schedule, mark: ScheduleMark, now: Date, timeZone: string, bh: BusinessHours | null): boolean {
  if (s.window && (!bh || !inBusinessHours(now, timeZone, bh))) return false;
  if (mark.lastSlot === null || mark.lastRunAt === null) return true;
  if (slotIndex(now, timeZone, s.everyMs) > mark.lastSlot) return true;
  return now.getTime() - new Date(mark.lastRunAt).getTime() >= s.everyMs;
}

export function markRun(s: Schedule, now: Date, timeZone: string): ScheduleMark {
  return { lastSlot: slotIndex(now, timeZone, s.everyMs), lastRunAt: now.toISOString() };
}
