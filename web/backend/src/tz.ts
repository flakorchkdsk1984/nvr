/**
 * Timezone and DST-safe temporal helpers powered by Node 22 ICU Intl APIs.
 * Every timestamp is stored in UTC ISO-8601 and projected into STATS_TZ (default America/Santiago)
 * for local-day, local-hour, and weekday (0 = Lunes .. 6 = Domingo) grouping.
 */

const formatterCache = new Map<string, Intl.DateTimeFormat>();
const hourPartsCache = new Map<
  string,
  Pick<LocalTimeParts, 'localDate' | 'localHour' | 'localDow' | 'tzOffsetMin' | 'bucketUtc' | 'year' | 'month' | 'day'>
>();

const WEEKDAY_TO_INDEX: Record<string, number> = {
  Mon: 0,
  Tue: 1,
  Wed: 2,
  Thu: 3,
  Fri: 4,
  Sat: 5,
  Sun: 6,
};

function getPartsFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    });
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

export interface LocalTimeParts {
  /** YYYY-MM-DD in target timeZone */
  localDate: string;
  /** 0..23 hour in target timeZone */
  localHour: number;
  /** 0 = Lunes .. 6 = Domingo in target timeZone */
  localDow: number;
  /** Signed offset in minutes (UTC + offset = local; e.g. -180 for -03:00, -240 for -04:00) */
  tzOffsetMin: number;
  /** Truncated UTC hour ISO string: YYYY-MM-DDTHH:00:00.000Z */
  bucketUtc: string;
  /** Numeric local components */
  year: number;
  month: number;
  day: number;
  minute: number;
  second: number;
}

/**
 * Convert a UTC timestamp (ms or ISO string) into local components in `timeZone`,
 * accurately tracking DST transitions without duplicating or dropping hours.
 */
export function getLocalParts(utcInput: number | string | Date, timeZone: string): LocalTimeParts {
  const ms = typeof utcInput === 'number' ? utcInput : utcInput instanceof Date ? utcInput.getTime() : Date.parse(utcInput);
  const safeMs = Number.isFinite(ms) ? ms : Date.now();
  const hourEpoch = Math.floor(safeMs / 3600_000);
  const secInHour = Math.floor((safeMs - hourEpoch * 3600_000) / 1000);
  const minute = Math.floor(secInHour / 60);
  const second = secInHour % 60;

  const cacheKey = `${timeZone}|${hourEpoch}`;
  let base = hourPartsCache.get(cacheKey);
  if (!base) {
    const d = new Date(hourEpoch * 3600_000);
    const parts = getPartsFormatter(timeZone).formatToParts(d);
    let year = 1970;
    let month = 1;
    let day = 1;
    let hour = 0;
    let weekdayStr = 'Mon';

    for (const p of parts) {
      if (p.type === 'year') year = Number(p.value);
      else if (p.type === 'month') month = Number(p.value);
      else if (p.type === 'day') day = Number(p.value);
      else if (p.type === 'hour') hour = Number(p.value) % 24;
      else if (p.type === 'weekday') weekdayStr = p.value;
    }

    const localAsUtcMs = Date.UTC(year, month - 1, day, hour, 0, 0);
    const tzOffsetMin = Math.round((localAsUtcMs - hourEpoch * 3600_000) / 60000);
    const pad2 = (n: number) => String(n).padStart(2, '0');

    base = {
      localDate: `${year}-${pad2(month)}-${pad2(day)}`,
      localHour: hour,
      localDow: WEEKDAY_TO_INDEX[weekdayStr] ?? 0,
      tzOffsetMin,
      bucketUtc: d.toISOString(),
      year,
      month,
      day,
    };

    if (hourPartsCache.size > 20_000) {
      hourPartsCache.clear();
    }
    hourPartsCache.set(cacheKey, base);
  }

  return {
    ...base,
    minute,
    second,
  };
}

/**
 * Find the exact UTC epoch ms corresponding to `YYYY-MM-DD HH:00:00` in `timeZone`.
 * Resolves DST transitions safely:
 * - On fall-back days where a local midnight occurs twice, returns the earliest occurrence (`resolve = 'first'`)
 *   or latest (`resolve = 'last'`).
 * - On spring-forward days where 00:00 is skipped in Chile (jumps 23:59 -> 01:00), picks the exact UTC instant
 *   when the local date begins.
 */
export function localDateBoundaryToUtcMs(
  localDate: string,
  boundary: 'start' | 'endExclusive',
  timeZone: string
): number {
  const [y, m, d] = localDate.split('-').map(Number);
  const targetDayUtc = Date.UTC(y, m - 1, d, 0, 0, 0, 0);
  const targetDateStr =
    boundary === 'start'
      ? localDate
      : new Date(targetDayUtc + 86400_000).toISOString().slice(0, 10);

  // Coarse guess: UTC midnight of targetDateStr + 3h (Santiago base), refine in 1h then 1m steps
  const [ty, tm, td] = targetDateStr.split('-').map(Number);
  const baseGuess = Date.UTC(ty, tm - 1, td, 0, 0, 0, 0);

  // Scan [-14h, +14h] around UTC midnight in 15-minute steps to handle any timezone / DST cleanly
  let lo = baseGuess - 15 * 3600_000;
  let hi = baseGuess + 15 * 3600_000;

  while (hi - lo > 60_000) {
    const mid = Math.floor((lo + hi) / 2);
    const p = getLocalParts(mid, timeZone);
    if (p.localDate < targetDateStr) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  // Exact minute/second walk around `hi` to locate exact boundary
  let probe = Math.floor(hi / 60_000) * 60_000;
  while (probe > baseGuess - 16 * 3600_000 && getLocalParts(probe - 1000, timeZone).localDate >= targetDateStr) {
    probe -= 60_000;
  }
  while (probe < baseGuess + 16 * 3600_000 && getLocalParts(probe, timeZone).localDate < targetDateStr) {
    probe += 1000;
  }
  return probe;
}

/**
 * Add signed calendar days to a `YYYY-MM-DD` string in UTC calendar space.
 */
export function shiftDateYmd(ymd: string, deltaDays: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

/**
 * Return today's `YYYY-MM-DD` in `timeZone`.
 */
export function todayLocalYmd(timeZone: string, nowMs: number = Date.now()): string {
  return getLocalParts(nowMs, timeZone).localDate;
}

/**
 * Compute all UTC hour buckets covering `[fromUtcMs, toUtcMs]` cleanly, including DST transitions.
 */
export function enumerateUtcHourBuckets(
  fromUtcMs: number,
  toUtcMs: number,
  timeZone: string
): Array<{ bucketUtc: string; localDate: string; localHour: number; localDow: number; tzOffsetMin: number }> {
  const startHourMs = Math.floor(fromUtcMs / 3600_000) * 3600_000;
  const endHourMs = Math.floor(Math.max(fromUtcMs, toUtcMs - 1) / 3600_000) * 3600_000;
  const buckets: Array<{ bucketUtc: string; localDate: string; localHour: number; localDow: number; tzOffsetMin: number }> = [];
  for (let ms = startHourMs; ms <= endHourMs; ms += 3600_000) {
    const parts = getLocalParts(ms, timeZone);
    buckets.push({
      bucketUtc: parts.bucketUtc,
      localDate: parts.localDate,
      localHour: parts.localHour,
      localDow: parts.localDow,
      tzOffsetMin: parts.tzOffsetMin,
    });
  }
  return buckets;
}

export function getIsoWeekKey(localDate: string): string {
  const [y, m, d] = localDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dayNum = dt.getUTCDay() || 7;
  dt.setUTCDate(dt.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((dt.getTime() - yearStart.getTime()) / 86400_000 + 1) / 7);
  return `${dt.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}
