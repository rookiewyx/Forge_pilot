// Adapted from Day.js (MIT License, Copyright (c) 2018-present, iamkun)
import { daysInMonth, monthDiff, padStart, prettyUnit } from "./utils.js";

const MS_A_SECOND = 1e3;
const MS_A_MINUTE = 6e4;
const MS_AN_HOUR = 36e5;
const MS_A_DAY = 864e5;
const MS_A_WEEK = 6048e5;

export class Dayjs {
  constructor(input) {
    this.$d = input instanceof Date ? new Date(input.getTime()) : new Date(input);
    if (Number.isNaN(this.$d.getTime())) {
      throw new Error(`Invalid date input: ${input}`);
    }
  }

  valueOf() {
    return this.$d.getTime();
  }

  year() {
    return this.$d.getUTCFullYear();
  }

  month() {
    return this.$d.getUTCMonth();
  }

  date() {
    return this.$d.getUTCDate();
  }

  formatIsoDate() {
    return `${this.year()}-${padStart(this.month() + 1, 2, "0")}-${padStart(this.date(), 2, "0")}`;
  }

  add(number, units) {
    const step = Number(number);
    const unit = prettyUnit(units);

    if (unit === "year" || unit === "month") {
      const monthDelta = unit === "year" ? step * 12 : step;
      const originalDay = this.date();
      const totalMonths = this.year() * 12 + this.month() + monthDelta;
      const targetYear = Math.floor(totalMonths / 12);
      const targetMonth = ((totalMonths % 12) + 12) % 12;
      const clampedDay = Math.min(originalDay, daysInMonth(targetYear, targetMonth));

      const next = new Date(this.$d.getTime());
      next.setUTCFullYear(targetYear, targetMonth, clampedDay);
      return new Dayjs(next);
    }

    const multipliers = {
      week: MS_A_WEEK,
      day: MS_A_DAY,
      hour: MS_AN_HOUR,
      minute: MS_A_MINUTE,
      second: MS_A_SECOND,
      millisecond: 1,
    };
    const factor = multipliers[unit] ?? 1;
    return new Dayjs(this.valueOf() + step * factor);
  }

  subtract(number, units) {
    return this.add(-number, units);
  }

  diff(input, units, float = false) {
    const unit = prettyUnit(units);
    const that = input instanceof Dayjs ? input : new Dayjs(input);
    const diffMs = this.valueOf() - that.valueOf();
    let result;

    if (unit === "year") {
      result = monthDiff(this, that) / 12;
    } else if (unit === "month") {
      result = monthDiff(this, that);
    } else if (unit === "week") {
      result = diffMs / MS_A_WEEK;
    } else if (unit === "day") {
      result = diffMs / MS_A_DAY;
    } else if (unit === "hour") {
      result = diffMs / MS_AN_HOUR;
    } else if (unit === "minute") {
      result = diffMs / MS_A_MINUTE;
    } else if (unit === "second") {
      result = diffMs / MS_A_SECOND;
    } else {
      result = diffMs;
    }

    return float ? result : Math.trunc(result);
  }
}

export function dayjs(input) {
  return new Dayjs(input);
}
