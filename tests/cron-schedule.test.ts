import assert from "node:assert/strict";
import { test } from "node:test";
import {
  describeCronSchedule,
  nextCronRun,
  parseCronSchedule,
  validateCronSchedule,
} from "../src/shared/cron-schedule";

test("parses standard 5-field cron expressions", () => {
  const everyMinute = parseCronSchedule("* * * * *");
  assert.equal(everyMinute.kind, "cron");
  assert.equal(everyMinute.minutes.length, 60);
  assert.equal(everyMinute.hours.length, 24);
  assert.equal(everyMinute.daysOfMonth.length, 31);
  assert.equal(everyMinute.months.length, 12);
  assert.deepEqual(everyMinute.daysOfWeek, [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(everyMinute.domRestricted, false);
  assert.equal(everyMinute.dowRestricted, false);

  const everyFive = parseCronSchedule("*/5 * * * *");
  assert.equal(everyFive.kind, "cron");
  assert.deepEqual(everyFive.minutes, [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55]);

  const steppedRangeAndOffset = parseCronSchedule("1-30/5 10/15 * * *");
  assert.equal(steppedRangeAndOffset.kind, "cron");
  assert.deepEqual(steppedRangeAndOffset.minutes, [1, 6, 11, 16, 21, 26]);
  assert.deepEqual(steppedRangeAndOffset.hours, [10]);

  const offsetMinutes = parseCronSchedule("10/15 * * * *");
  assert.equal(offsetMinutes.kind, "cron");
  assert.deepEqual(offsetMinutes.minutes, [10, 25, 40, 55]);

  const workHours = parseCronSchedule("0 9-17 * * 1-5");
  assert.equal(workHours.kind, "cron");
  assert.deepEqual(workHours.minutes, [0]);
  assert.deepEqual(workHours.hours, [9, 10, 11, 12, 13, 14, 15, 16, 17]);
  assert.deepEqual(workHours.daysOfWeek, [1, 2, 3, 4, 5]);
  assert.equal(workHours.domRestricted, false);
  assert.equal(workHours.dowRestricted, true);

  const twiceMonthly = parseCronSchedule("30 2 1,15 * *");
  assert.equal(twiceMonthly.kind, "cron");
  assert.deepEqual(twiceMonthly.minutes, [30]);
  assert.deepEqual(twiceMonthly.hours, [2]);
  assert.deepEqual(twiceMonthly.daysOfMonth, [1, 15]);
  assert.equal(twiceMonthly.domRestricted, true);
  assert.equal(twiceMonthly.dowRestricted, false);
});

test("normalizes day-of-week 7 to 0 across single values, lists, and ranges", () => {
  const sunday = parseCronSchedule("0 0 * * 7");
  assert.equal(sunday.kind, "cron");
  assert.deepEqual(sunday.daysOfWeek, [0]);

  const deduped = parseCronSchedule("0 0 * * 0,7");
  assert.equal(deduped.kind, "cron");
  assert.deepEqual(deduped.daysOfWeek, [0]);

  const weekendRange = parseCronSchedule("0 0 * * 5-7");
  assert.equal(weekendRange.kind, "cron");
  assert.deepEqual(weekendRange.daysOfWeek, [0, 5, 6]);

  const oddWeekdays = parseCronSchedule("0 0 * * 1/2");
  assert.equal(oddWeekdays.kind, "cron");
  assert.deepEqual(oddWeekdays.daysOfWeek, [1, 3, 5]);
});

test("parses @every intervals and common macros", () => {
  assert.deepEqual(parseCronSchedule("@every 10s"), {
    kind: "interval",
    intervalMs: 10_000,
    raw: "@every 10s",
  });
  assert.deepEqual(parseCronSchedule("@every 30s"), {
    kind: "interval",
    intervalMs: 30_000,
    raw: "@every 30s",
  });
  assert.deepEqual(parseCronSchedule("@every 5m"), {
    kind: "interval",
    intervalMs: 300_000,
    raw: "@every 5m",
  });
  assert.deepEqual(parseCronSchedule("@every 2h"), {
    kind: "interval",
    intervalMs: 7_200_000,
    raw: "@every 2h",
  });
  assert.deepEqual(parseCronSchedule("@every 720h"), {
    kind: "interval",
    intervalMs: 30 * 24 * 3_600_000,
    raw: "@every 720h",
  });

  const hourly = parseCronSchedule("@hourly");
  assert.equal(hourly.kind, "cron");
  assert.deepEqual(hourly.minutes, [0]);
  assert.equal(hourly.hours.length, 24);
  assert.equal(hourly.domRestricted, false);
  assert.equal(hourly.dowRestricted, false);

  const daily = parseCronSchedule("@daily");
  assert.equal(daily.kind, "cron");
  assert.deepEqual(daily.minutes, [0]);
  assert.deepEqual(daily.hours, [0]);

  const weekly = parseCronSchedule("@weekly");
  assert.equal(weekly.kind, "cron");
  assert.deepEqual(weekly.minutes, [0]);
  assert.deepEqual(weekly.hours, [0]);
  assert.deepEqual(weekly.daysOfWeek, [0]);
  assert.equal(weekly.domRestricted, false);
  assert.equal(weekly.dowRestricted, true);
});

test("computes nextCronRun for standard cron expressions in UTC", () => {
  const original = new Date("2026-07-01T12:00:00.000Z");
  assert.equal(nextCronRun("* * * * *", original).toISOString(), "2026-07-01T12:01:00.000Z");
  assert.equal(original.toISOString(), "2026-07-01T12:00:00.000Z");

  assert.equal(
    nextCronRun("* * * * *", new Date("2026-07-01T11:59:59.999Z")).toISOString(),
    "2026-07-01T12:00:00.000Z",
  );
  assert.equal(
    nextCronRun("*/5 * * * *", new Date("2026-07-01T12:00:00.000Z")).toISOString(),
    "2026-07-01T12:05:00.000Z",
  );
  assert.equal(
    nextCronRun("*/5 * * * *", new Date("2026-07-01T12:04:59.999Z")).toISOString(),
    "2026-07-01T12:05:00.000Z",
  );
  assert.equal(
    nextCronRun("0 9-17 * * 1-5", new Date("2026-07-03T17:00:00.000Z")).toISOString(),
    "2026-07-06T09:00:00.000Z",
  );
  assert.equal(
    nextCronRun("30 2 1,15 * *", new Date("2026-07-01T02:30:00.000Z")).toISOString(),
    "2026-07-15T02:30:00.000Z",
  );
  assert.equal(
    nextCronRun("0 0 * * 7", new Date("2026-07-04T23:59:00.000Z")).toISOString(),
    "2026-07-05T00:00:00.000Z",
  );
  assert.equal(
    nextCronRun("@hourly", new Date("2026-07-01T12:00:00.000Z")).toISOString(),
    "2026-07-01T13:00:00.000Z",
  );
  assert.equal(
    nextCronRun("@daily", new Date("2026-07-01T00:00:00.000Z")).toISOString(),
    "2026-07-02T00:00:00.000Z",
  );
  assert.equal(
    nextCronRun("@weekly", new Date("2026-07-05T00:00:00.000Z")).toISOString(),
    "2026-07-12T00:00:00.000Z",
  );
  assert.equal(
    nextCronRun("0 0 1 1 *", new Date("2026-12-31T23:59:59.000Z")).toISOString(),
    "2027-01-01T00:00:00.000Z",
  );
  assert.equal(
    nextCronRun("0 0 31 * *", new Date("2026-01-31T00:00:00.000Z")).toISOString(),
    "2026-03-31T00:00:00.000Z",
  );
  assert.equal(
    nextCronRun("30 23 * * *", new Date("2026-07-31T23:45:00.000Z")).toISOString(),
    "2026-08-01T23:30:00.000Z",
  );
  assert.equal(
    nextCronRun("30 23 31 12 *", new Date("2026-12-31T23:45:00.000Z")).toISOString(),
    "2027-12-31T23:30:00.000Z",
  );

  const beforeDefault = Date.now();
  const nextDefault = nextCronRun("* * * * *");
  assert.ok(nextDefault.getTime() > beforeDefault);
});

test("applies standard cron DOM/DOW OR semantics when both fields are restricted", () => {
  // July 2026: Mon Jul 13, Wed Jul 15, Mon Jul 20.
  assert.equal(
    nextCronRun("0 0 15 * 1", new Date("2026-07-12T00:00:00.000Z")).toISOString(),
    "2026-07-13T00:00:00.000Z",
  );
  assert.equal(
    nextCronRun("0 0 15 * 1", new Date("2026-07-13T00:00:00.000Z")).toISOString(),
    "2026-07-15T00:00:00.000Z",
  );
  assert.equal(
    nextCronRun("0 0 15 * 1", new Date("2026-07-15T00:00:00.000Z")).toISOString(),
    "2026-07-20T00:00:00.000Z",
  );

  assert.equal(
    nextCronRun("0 0 15 * *", new Date("2026-07-12T00:00:00.000Z")).toISOString(),
    "2026-07-15T00:00:00.000Z",
  );

  assert.equal(validateCronSchedule("0 0 31 2 1"), null);
  assert.equal(
    nextCronRun("0 0 31 2 1", new Date("2026-01-31T00:00:00.000Z")).toISOString(),
    "2026-02-02T00:00:00.000Z",
  );
});

test("handles leap day schedules across 4-year and century boundaries", () => {
  assert.equal(validateCronSchedule("0 0 29 2 *"), null);
  assert.equal(
    nextCronRun("0 0 29 2 *", new Date("2025-01-01T00:00:00.000Z")).toISOString(),
    "2028-02-29T00:00:00.000Z",
  );
  assert.equal(
    nextCronRun("0 0 29 2 *", new Date("2024-02-29T00:00:00.000Z")).toISOString(),
    "2028-02-29T00:00:00.000Z",
  );
  // 2100 is not a leap year, so the next Feb 29 after 2096 is 2104.
  assert.equal(
    nextCronRun("0 0 29 2 *", new Date("2096-02-29T00:00:00.000Z")).toISOString(),
    "2104-02-29T00:00:00.000Z",
  );
});

test("aligns @every intervals deterministically to fixed windows strictly after reference", () => {
  const early = nextCronRun("@every 5m", new Date("2026-07-01T12:00:00.000Z"));
  const middle = nextCronRun("@every 5m", new Date("2026-07-01T12:02:13.456Z"));
  const late = nextCronRun("@every 5m", new Date("2026-07-01T12:04:59.999Z"));
  assert.equal(early.toISOString(), "2026-07-01T12:05:00.000Z");
  assert.equal(middle.toISOString(), early.toISOString());
  assert.equal(late.toISOString(), early.toISOString());

  const boundary = new Date("2026-07-01T12:05:00.000Z");
  const nextSlot = nextCronRun("@every 5m", boundary);
  assert.equal(nextSlot.toISOString(), "2026-07-01T12:10:00.000Z");
  assert.ok(nextSlot.getTime() > boundary.getTime());

  const secA = nextCronRun("@every 30s", new Date("2026-07-01T12:00:01.000Z"));
  const secB = nextCronRun("@every 30s", new Date("2026-07-01T12:00:29.500Z"));
  assert.equal(secA.toISOString(), "2026-07-01T12:00:30.000Z");
  assert.equal(secB.toISOString(), secA.toISOString());

  const hourSlot = nextCronRun("@every 2h", new Date("2026-07-01T12:00:00.000Z"));
  assert.equal(hourSlot.toISOString(), "2026-07-01T14:00:00.000Z");
});

test("rejects invalid schedules and impossible dates", () => {
  const invalid = [
    "",
    "   ",
    "* * * *",
    "* * * * * *",
    "60 * * * *",
    "* 24 * * *",
    "* * 0 * *",
    "* * 32 * *",
    "* * * 0 *",
    "* * * 13 *",
    "* * * * 8",
    "5-2 * * * *",
    "*/0 * * * *",
    "1-10/0 * * * *",
    "*/5/2 * * * *",
    "1-2-3 * * * *",
    "1, * * * *",
    ",1 * * * *",
    "1,,2 * * * *",
    "-1 * * * *",
    "@every 5s",
    "@every 9s",
    "@every 0m",
    "@every -5m",
    "@every 721h",
    "@every 1d",
    "@every 1.5m",
    "@every",
    "@every 30s extra",
    "@monthly",
    "@bogus",
    "0 0 31 2 *",
    "0 0 30 2 *",
    "0 0 31 4 *",
    "0 0 31 4,6,9,11 *",
    "not a cron",
    "a b c d e",
    "* * * * mon",
    "1a * * * *",
  ];

  for (const expr of invalid) {
    const error = validateCronSchedule(expr);
    assert.equal(typeof error, "string", `expected error for "${expr}"`);
    assert.ok(error && error.length > 0, `expected non-empty error for "${expr}"`);
    assert.throws(
      () => parseCronSchedule(expr),
      Error,
      `expected parseCronSchedule to throw for "${expr}"`,
    );
  }

  assert.throws(() => nextCronRun("0 0 31 2 *", new Date("2026-01-01T00:00:00.000Z")), Error);
  assert.throws(() => nextCronRun("* * * * *", new Date(Number.NaN)), Error);
});

test("describes common schedules concisely and falls back to normalized expression", () => {
  assert.equal(describeCronSchedule("* * * * *"), "Every minute");
  assert.equal(describeCronSchedule("*/5 * * * *"), "Every 5 minutes");
  assert.equal(describeCronSchedule("*/15 * * * *"), "Every 15 minutes");
  assert.equal(describeCronSchedule("@every 30s"), "Every 30 seconds");
  assert.equal(describeCronSchedule("@every 5m"), "Every 5 minutes");
  assert.equal(describeCronSchedule("@every 2h"), "Every 2 hours");
  assert.equal(describeCronSchedule("@hourly"), "Every hour");
  assert.equal(describeCronSchedule("15 * * * *"), "Hourly at :15 UTC");
  assert.equal(describeCronSchedule("0 */6 * * *"), "Every 6 hours");
  assert.equal(describeCronSchedule("@daily"), "Daily at 00:00 UTC");
  assert.equal(describeCronSchedule("30 9 * * *"), "Daily at 09:30 UTC");
  assert.equal(describeCronSchedule("@weekly"), "Weekly on Sunday at 00:00 UTC");
  assert.equal(describeCronSchedule("0 0 * * 7"), "Weekly on Sunday at 00:00 UTC");
  assert.equal(describeCronSchedule("0 9 * * 1-5"), "Weekdays at 09:00 UTC");
  assert.equal(describeCronSchedule("30 2 1,15 * *"), "Monthly on days 1, 15 at 02:30 UTC");
  assert.equal(describeCronSchedule("0   9-17  *  *  1-5"), "0 9-17 * * 1-5");
  assert.equal(describeCronSchedule("0 0 29 2 *"), "0 0 29 2 *");
  assert.throws(() => describeCronSchedule("invalid"), Error);
});
