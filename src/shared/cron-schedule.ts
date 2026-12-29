const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const MIN_INTERVAL_MS = 10_000;
const MAX_INTERVAL_MS = 30 * 24 * HOUR_MS;
const MAX_SEARCH_YEARS = 8;

const INTERVAL_UNIT_MS: Record<string, number> = {
  s: 1_000,
  m: MINUTE_MS,
  h: HOUR_MS,
};

const MACROS: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@weekly": "0 0 * * 0",
};

const MAX_DAYS_IN_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

const DAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

const SHORT_DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

interface FieldSpec {
  readonly name: string;
  readonly min: number;
  readonly max: number;
  readonly inputMax: number;
  readonly normalize?: (value: number) => number;
}

const MINUTE_SPEC: FieldSpec = { name: "minute", min: 0, max: 59, inputMax: 59 };
const HOUR_SPEC: FieldSpec = { name: "hour", min: 0, max: 23, inputMax: 23 };
const DOM_SPEC: FieldSpec = { name: "day-of-month", min: 1, max: 31, inputMax: 31 };
const MONTH_SPEC: FieldSpec = { name: "month", min: 1, max: 12, inputMax: 12 };
const DOW_SPEC: FieldSpec = {
  name: "day-of-week",
  min: 0,
  max: 6,
  inputMax: 7,
  normalize: (value) => (value === 7 ? 0 : value),
};

export type ParsedSchedule =
  | { kind: "interval"; intervalMs: number; raw: string }
  | {
      kind: "cron";
      minutes: number[];
      hours: number[];
      daysOfMonth: number[];
      months: number[];
      daysOfWeek: number[];
      domRestricted: boolean;
      dowRestricted: boolean;
      raw: string;
    };

function parseStrictInt(token: string, label: string): number {
  if (!/^\d+$/.test(token)) {
    throw new Error(`Invalid ${label} value "${token}"`);
  }
  const value = Number(token);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`Out-of-range ${label} value "${token}"`);
  }
  return value;
}

function parseInterval(trimmed: string): ParsedSchedule {
  const match = /^@every\s+([+-]?\d+)([a-zA-Z]+)$/i.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid @every schedule "${trimmed}": expected "@every <N><s|m|h>"`);
  }
  const [, rawAmount, rawUnit] = match;
  const unit = rawUnit.toLowerCase();
  const unitMs = INTERVAL_UNIT_MS[unit];
  if (!unitMs) {
    throw new Error(`Unsupported interval unit "${rawUnit}": use s, m, or h`);
  }
  const amount = Number(rawAmount);
  if (amount <= 0) {
    throw new Error(`Interval must be greater than 0, got "${rawAmount}${rawUnit}"`);
  }
  if (!Number.isSafeInteger(amount)) {
    throw new Error("Interval cannot exceed 30 days");
  }
  const intervalMs = amount * unitMs;
  if (intervalMs < MIN_INTERVAL_MS) {
    throw new Error("Interval must be at least 10 seconds");
  }
  if (intervalMs > MAX_INTERVAL_MS) {
    throw new Error("Interval cannot exceed 30 days");
  }
  return { kind: "interval", intervalMs, raw: trimmed };
}

function parseField(field: string, spec: FieldSpec): number[] {
  const values = new Set<number>();
  const segments = field.split(",");
  for (const segment of segments) {
    if (segment.length === 0) {
      throw new Error(`Empty list item in ${spec.name} field "${field}"`);
    }
    const stepParts = segment.split("/");
    if (stepParts.length > 2) {
      throw new Error(`Invalid step syntax "${segment}" in ${spec.name} field`);
    }
    const [base, stepToken] = stepParts;
    const hasStep = stepToken !== undefined;
    const step = hasStep ? parseStrictInt(stepToken, `${spec.name} step`) : 1;
    if (step < 1) {
      throw new Error(`Step must be at least 1 in ${spec.name} field "${segment}"`);
    }

    let start: number;
    let end: number;
    if (base === "*") {
      start = spec.min;
      end = spec.max;
    } else if (base.includes("-")) {
      const rangeParts = base.split("-");
      if (rangeParts.length !== 2) {
        throw new Error(`Invalid range "${base}" in ${spec.name} field`);
      }
      start = parseStrictInt(rangeParts[0], spec.name);
      end = parseStrictInt(rangeParts[1], spec.name);
      if (start < spec.min || start > spec.inputMax || end < spec.min || end > spec.inputMax) {
        throw new Error(
          `Value in ${spec.name} range "${base}" must be between ${spec.min} and ${spec.inputMax}`,
        );
      }
      if (start > end) {
        throw new Error(`Range start exceeds end in ${spec.name} field "${base}"`);
      }
    } else {
      const single = parseStrictInt(base, spec.name);
      if (single < spec.min || single > spec.inputMax) {
        throw new Error(`${spec.name} value ${single} must be between ${spec.min} and ${spec.inputMax}`);
      }
      start = single;
      end = hasStep ? Math.max(spec.max, single) : single;
    }

    for (let current = start; current <= end; current += step) {
      values.add(spec.normalize ? spec.normalize(current) : current);
    }
  }
  return Array.from(values).sort((a, b) => a - b);
}

function hasValidCalendarDate(months: readonly number[], daysOfMonth: readonly number[]): boolean {
  for (const month of months) {
    const maxDay = MAX_DAYS_IN_MONTH[month];
    for (const day of daysOfMonth) {
      if (day <= maxDay) return true;
    }
  }
  return false;
}

function parseFiveFieldCron(expression: string, raw: string): ParsedSchedule {
  const fields = expression.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(
      `Expected 5 cron fields (minute hour day-of-month month day-of-week), got ${fields.length}`,
    );
  }
  const [minuteField, hourField, domField, monthField, dowField] = fields;
  const minutes = parseField(minuteField, MINUTE_SPEC);
  const hours = parseField(hourField, HOUR_SPEC);
  const daysOfMonth = parseField(domField, DOM_SPEC);
  const months = parseField(monthField, MONTH_SPEC);
  const daysOfWeek = parseField(dowField, DOW_SPEC);
  const domRestricted = domField !== "*";
  const dowRestricted = dowField !== "*";

  if (!dowRestricted && !hasValidCalendarDate(months, daysOfMonth)) {
    throw new Error(`Cron schedule "${raw}" matches no valid calendar date`);
  }

  return {
    kind: "cron",
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    domRestricted,
    dowRestricted,
    raw,
  };
}

export function parseCronSchedule(expression: string): ParsedSchedule {
  const trimmed = expression.trim();
  if (trimmed.length === 0) {
    throw new Error("Cron schedule cannot be empty");
  }
  if (trimmed.startsWith("@")) {
    if (/^@every(?:\s|$)/i.test(trimmed)) {
      return parseInterval(trimmed);
    }
    const macro = MACROS[trimmed.toLowerCase()];
    if (macro) {
      return parseFiveFieldCron(macro, trimmed);
    }
    throw new Error(`Unknown cron macro "${trimmed}"`);
  }
  return parseFiveFieldCron(trimmed, trimmed);
}

export function validateCronSchedule(expression: string): string | null {
  try {
    parseCronSchedule(expression);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function nextAlignedSlot(timestampMs: number, stepMs: number): number {
  const remainder = ((timestampMs % stepMs) + stepMs) % stepMs;
  return timestampMs - remainder + stepMs;
}

function daysInMonthUtc(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function dayOfWeekUtc(year: number, month: number, day: number): number {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

function findAtOrAfter(sorted: readonly number[], value: number): number | undefined {
  for (const candidate of sorted) {
    if (candidate >= value) return candidate;
  }
  return undefined;
}

export function nextCronRun(expression: string, after: Date = new Date()): Date {
  if (!(after instanceof Date) || Number.isNaN(after.getTime())) {
    throw new Error("Reference date must be a valid Date");
  }
  const schedule = parseCronSchedule(expression);
  if (schedule.kind === "interval") {
    return new Date(nextAlignedSlot(after.getTime(), schedule.intervalMs));
  }

  const domSet = new Set(schedule.daysOfMonth);
  const dowSet = new Set(schedule.daysOfWeek);
  const matchesDay = (year: number, month: number, day: number): boolean => {
    const domMatches = domSet.has(day);
    const dowMatches = dowSet.has(dayOfWeekUtc(year, month, day));
    if (schedule.domRestricted && schedule.dowRestricted) {
      return domMatches || dowMatches;
    }
    return domMatches && dowMatches;
  };

  const start = new Date(nextAlignedSlot(after.getTime(), MINUTE_MS));
  let year = start.getUTCFullYear();
  let month = start.getUTCMonth() + 1;
  let day = start.getUTCDate();
  let hour = start.getUTCHours();
  let minute = start.getUTCMinutes();
  const maxYear = year + MAX_SEARCH_YEARS;

  const advanceMonth = () => {
    month += 1;
    if (month > 12) {
      year += 1;
      month = 1;
    }
    day = 1;
    hour = schedule.hours[0];
    minute = schedule.minutes[0];
  };
  const advanceDay = (maxDay: number) => {
    day += 1;
    if (day > maxDay) {
      advanceMonth();
      return;
    }
    hour = schedule.hours[0];
    minute = schedule.minutes[0];
  };

  while (year <= maxYear) {
    const nextMonth = findAtOrAfter(schedule.months, month);
    if (nextMonth === undefined) {
      year += 1;
      month = schedule.months[0];
      day = 1;
      hour = schedule.hours[0];
      minute = schedule.minutes[0];
      continue;
    }
    if (nextMonth !== month) {
      month = nextMonth;
      day = 1;
      hour = schedule.hours[0];
      minute = schedule.minutes[0];
    }

    const maxDay = daysInMonthUtc(year, month);
    let matchedDay = -1;
    for (let candidateDay = day; candidateDay <= maxDay; candidateDay += 1) {
      if (matchesDay(year, month, candidateDay)) {
        matchedDay = candidateDay;
        break;
      }
    }
    if (matchedDay === -1) {
      advanceMonth();
      continue;
    }
    if (matchedDay !== day) {
      day = matchedDay;
      hour = schedule.hours[0];
      minute = schedule.minutes[0];
    }

    const nextHour = findAtOrAfter(schedule.hours, hour);
    if (nextHour === undefined) {
      advanceDay(maxDay);
      continue;
    }
    if (nextHour !== hour) {
      hour = nextHour;
      minute = schedule.minutes[0];
    }

    const nextMinute = findAtOrAfter(schedule.minutes, minute);
    if (nextMinute === undefined) {
      hour += 1;
      if (hour > 23) {
        advanceDay(maxDay);
      } else {
        minute = schedule.minutes[0];
      }
      continue;
    }

    return new Date(Date.UTC(year, month - 1, day, hour, nextMinute, 0, 0));
  }

  throw new Error(
    `No matching run found within ${MAX_SEARCH_YEARS} years for schedule "${schedule.raw}"`,
  );
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function formatUtcTime(hour: number, minute: number): string {
  return `${pad2(hour)}:${pad2(minute)} UTC`;
}

function uniformDivisorStep(values: readonly number[], period: number): number | null {
  if (values.length < 2 || values[0] !== 0) return null;
  const step = values[1];
  if (step <= 1 || period % step !== 0 || values.length !== period / step) return null;
  for (let i = 0; i < values.length; i += 1) {
    if (values[i] !== i * step) return null;
  }
  return step;
}

export function describeCronSchedule(expression: string): string {
  const schedule = parseCronSchedule(expression);
  if (schedule.kind === "interval") {
    if (schedule.intervalMs % HOUR_MS === 0) {
      const hours = schedule.intervalMs / HOUR_MS;
      return hours === 1 ? "Every hour" : `Every ${hours} hours`;
    }
    if (schedule.intervalMs % MINUTE_MS === 0) {
      const minutes = schedule.intervalMs / MINUTE_MS;
      return minutes === 1 ? "Every minute" : `Every ${minutes} minutes`;
    }
    return `Every ${schedule.intervalMs / 1_000} seconds`;
  }

  const allMonths = schedule.months.length === 12;
  const allHours = schedule.hours.length === 24;
  const allMinutes = schedule.minutes.length === 60;
  const everyDay = !schedule.domRestricted && !schedule.dowRestricted;

  if (allMonths && everyDay) {
    if (allHours && allMinutes) {
      return "Every minute";
    }
    if (allHours) {
      const minuteStep = uniformDivisorStep(schedule.minutes, 60);
      if (minuteStep !== null) {
        return `Every ${minuteStep} minutes`;
      }
      if (schedule.minutes.length === 1) {
        const minute = schedule.minutes[0];
        return minute === 0 ? "Every hour" : `Hourly at :${pad2(minute)} UTC`;
      }
    }
    if (schedule.minutes.length === 1) {
      const minute = schedule.minutes[0];
      const hourStep = uniformDivisorStep(schedule.hours, 24);
      if (hourStep !== null) {
        return minute === 0
          ? `Every ${hourStep} hours`
          : `Every ${hourStep} hours at :${pad2(minute)} UTC`;
      }
      if (schedule.hours.length === 1) {
        return `Daily at ${formatUtcTime(schedule.hours[0], minute)}`;
      }
    }
  }

  if (allMonths && schedule.minutes.length === 1 && schedule.hours.length === 1) {
    const time = formatUtcTime(schedule.hours[0], schedule.minutes[0]);
    if (!schedule.domRestricted && schedule.dowRestricted) {
      const dows = schedule.daysOfWeek;
      if (dows.length === 1) {
        return `Weekly on ${DAY_NAMES[dows[0]]} at ${time}`;
      }
      if (dows.length === 5 && dows.every((d, i) => d === i + 1)) {
        return `Weekdays at ${time}`;
      }
      if (dows.length === 2 && dows[0] === 0 && dows[1] === 6) {
        return `Weekends at ${time}`;
      }
      return `${dows.map((d) => SHORT_DAY_NAMES[d]).join(", ")} at ${time}`;
    }
    if (schedule.domRestricted && !schedule.dowRestricted) {
      const doms = schedule.daysOfMonth;
      if (doms.length === 1) {
        return `Monthly on day ${doms[0]} at ${time}`;
      }
      if (doms.length <= 4) {
        return `Monthly on days ${doms.join(", ")} at ${time}`;
      }
    }
  }

  return schedule.raw.replace(/\s+/g, " ");
}
