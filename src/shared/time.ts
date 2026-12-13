export type EnergyPeriod = 'today' | 'week' | 'month';

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getTzPartsFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
      hour12: false
    });
    formatterCache.set(timezone, fmt);
  }
  return fmt;
}

export function nowMs(): number {
  return Date.now();
}

/**
 * Converts a timestamp (seconds, ms, or ISO/date string) into epoch milliseconds.
 */
export function toEpochMs(input: number | string | undefined | null, fallbackMs?: number): number {
  if (typeof input === 'number' && Number.isFinite(input) && input > 0) {
    // Distinguish seconds (< 1e11) vs milliseconds
    return input < 1e11 ? Math.round(input * 1000) : Math.round(input);
  }
  if (typeof input === 'string' && input.trim() !== '' && input.trim() !== '0') {
    const asNum = Number(input);
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum < 1e11 ? Math.round(asNum * 1000) : Math.round(asNum);
    }
    const parsed = Date.parse(input);
    if (!Number.isNaN(parsed)) {
      return parsed;
    }
  }
  return fallbackMs ?? Date.now();
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekdayIndex: number; // 0 = Sun ... 6 = Sat
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6
};

function getZonedParts(epochMs: number, timezone: string): ZonedParts {
  const parts = getTzPartsFormatter(timezone).formatToParts(new Date(epochMs));
  const lookup: Record<string, string> = {};
  for (const p of parts) {
    lookup[p.type] = p.value;
  }
  return {
    year: Number(lookup.year),
    month: Number(lookup.month),
    day: Number(lookup.day),
    hour: Number(lookup.hour) % 24,
    minute: Number(lookup.minute),
    second: Number(lookup.second),
    weekdayIndex: WEEKDAY_MAP[lookup.weekday ?? 'Sun'] ?? 0
  };
}

/**
 * Computes the UTC epoch ms corresponding to 00:00:00 on a given calendar date in `timezone`.
 */
function zonedMidnightToUtcMs(year: number, month: number, day: number, timezone: string): number {
  const approxUtc = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  const actual = getZonedParts(approxUtc, timezone);
  const actualUtcWall = Date.UTC(
    actual.year,
    actual.month - 1,
    actual.day,
    actual.hour,
    actual.minute,
    actual.second,
    0
  );
  const offsetMs = actualUtcWall - approxUtc;
  return approxUtc - offsetMs;
}

/**
 * Returns [fromMs, toMs] for 'today', 'week' (Monday-start), or 'month' in the configured timezone.
 */
export function getPeriodRangeMs(
  period: EnergyPeriod,
  timezone = 'Asia/Taipei',
  now = Date.now()
): { fromMs: number; toMs: number } {
  const safeTz = timezone || 'UTC';
  const current = getZonedParts(now, safeTz);

  if (period === 'today') {
    const fromMs = zonedMidnightToUtcMs(current.year, current.month, current.day, safeTz);
    return { fromMs, toMs: now };
  }

  if (period === 'week') {
    // Monday-start week
    const daysSinceMonday = (current.weekdayIndex + 6) % 7;
    const todayMidnight = zonedMidnightToUtcMs(current.year, current.month, current.day, safeTz);
    const targetApprox = todayMidnight - daysSinceMonday * 86_400_000 + 12 * 3_600_000;
    const mondayParts = getZonedParts(targetApprox, safeTz);
    const fromMs = zonedMidnightToUtcMs(mondayParts.year, mondayParts.month, mondayParts.day, safeTz);
    return { fromMs, toMs: now };
  }

  // month
  const fromMs = zonedMidnightToUtcMs(current.year, current.month, 1, safeTz);
  return { fromMs, toMs: now };
}
