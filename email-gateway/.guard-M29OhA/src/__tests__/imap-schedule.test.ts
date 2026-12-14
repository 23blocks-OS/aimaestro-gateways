import { describe, it } from 'node:test';
import assert from 'node:assert';
import { isDue, markRun, localTime, inBusinessHours } from '../imap-schedule.js';

const NY = 'America/New_York';
const bh = { days: [1, 2, 3, 4, 5], startMin: 8 * 60, endMin: 18 * 60 };
const every = (min: number, window = false) => ({ everyMs: min * 60_000, window });
const t = (iso: string) => new Date(iso);
const never = { lastSlot: null, lastRunAt: null };

describe('schedules', () => {
  it('local time follows the zone and DST', () => {
    assert.deepStrictEqual(localTime(t('2026-12-14T13:30:00Z'), NY), { weekday: 1, minutes: 8 * 60 + 30, offsetMs: -5 * 3600_000 });
    assert.strictEqual(localTime(t('2026-07-14T12:30:00Z'), NY).offsetMs, -4 * 3600_000);
  });

  it('ticks are aligned to the wall clock: a 30-minute group polls at :00 and :30', () => {
    const s = every(30);
    const mark = markRun(s, t('2026-12-14T15:05:00Z'), NY);
    assert.strictEqual(isDue(s, mark, t('2026-12-14T15:29:59Z'), NY, null), false);
    assert.strictEqual(isDue(s, mark, t('2026-12-14T15:30:00Z'), NY, null), true);
  });

  it('a restart does not shift ticks, and several missed ticks run once', () => {
    const s = every(5);
    const mark = markRun(s, t('2026-12-14T15:00:00Z'), NY);
    const late = t('2026-12-14T16:02:00Z'); // 12 ticks missed
    assert.strictEqual(isDue(s, mark, late, NY, null), true);
    const after = markRun(s, late, NY);
    assert.strictEqual(isDue(s, after, t('2026-12-14T16:04:59Z'), NY, null), false);
    assert.strictEqual(isDue(s, after, t('2026-12-14T16:05:00Z'), NY, null), true);
  });

  it('never run: due at once', () => assert.strictEqual(isDue(every(30), never, t('2026-12-14T15:01:00Z'), NY, null), true));

  it('a business-hours group does not poll outside the window and catches up at opening', () => {
    const s = every(5, true);
    const friEvening = t('2026-12-11T23:30:00Z'); // Fri 18:30 New York
    assert.strictEqual(inBusinessHours(friEvening, NY, bh), false);
    const mark = markRun(s, t('2026-12-11T22:55:00Z'), NY); // Fri 17:55, last poll of the day
    assert.strictEqual(isDue(s, mark, friEvening, NY, bh), false);
    assert.strictEqual(isDue(s, mark, t('2026-12-12T15:00:00Z'), NY, bh), false); // Saturday
    assert.strictEqual(isDue(s, mark, t('2026-12-14T12:59:00Z'), NY, bh), false); // Mon 07:59
    assert.strictEqual(isDue(s, mark, t('2026-12-14T13:00:00Z'), NY, bh), true); // Mon 08:00
    assert.strictEqual(isDue(s, never, t('2026-12-13T15:00:00Z'), NY, bh), false); // Sunday, never run: still not due
  });

  it('the window follows DST (08:00 local in winter and in summer)', () => {
    assert.strictEqual(inBusinessHours(t('2026-07-13T12:00:00Z'), NY, bh), true); // Mon 08:00 EDT
    assert.strictEqual(inBusinessHours(t('2026-07-13T11:59:00Z'), NY, bh), false);
    assert.strictEqual(inBusinessHours(t('2026-12-14T13:00:00Z'), NY, bh), true); // Mon 08:00 EST
    assert.strictEqual(inBusinessHours(t('2026-12-14T12:59:00Z'), NY, bh), false);
  });

  it('DST fall-back (slots move back an hour) never stops polling for an hour', () => {
    const s = every(5);
    // 2026-11-01 01:55 EDT = 05:55Z; five minutes later it is 01:00 EST = 06:00Z
    const mark = markRun(s, t('2026-11-01T05:55:00Z'), NY);
    assert.strictEqual(isDue(s, mark, t('2026-11-01T06:00:00Z'), NY, null), true);
    const m2 = markRun(s, t('2026-11-01T06:00:00Z'), NY);
    assert.strictEqual(isDue(s, m2, t('2026-11-01T06:04:00Z'), NY, null), false);
    assert.strictEqual(isDue(s, m2, t('2026-11-01T06:05:00Z'), NY, null), true);
  });

  it('DST spring-forward runs once, not once per skipped slot', () => {
    const s = every(30);
    const mark = markRun(s, t('2026-03-08T06:45:00Z'), NY); // 01:45 EST
    const after = t('2026-03-08T07:00:00Z'); // 03:00 EDT
    assert.strictEqual(isDue(s, mark, after, NY, null), true);
    assert.strictEqual(isDue(s, markRun(s, after, NY), t('2026-03-08T07:10:00Z'), NY, null), false);
  });
});
