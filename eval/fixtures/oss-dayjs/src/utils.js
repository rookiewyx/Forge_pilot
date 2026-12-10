// Adapted from Day.js (MIT License, Copyright (c) 2018-present, iamkun)

export function padStart(str, length, pad) {
  const s = String(str);
  if (!s || s.length >= length) return s;
  return `${Array(length + 1 - s.length).join(pad)}${s}`;
}

export function prettyUnit(u) {
  const special = {
    M: "month",
    y: "year",
    w: "week",
    d: "day",
    D: "date",
    h: "hour",
    m: "minute",
    s: "second",
    ms: "millisecond",
  };
  return special[u] || String(u || "").toLowerCase().replace(/s$/, "");
}

export function daysInMonth(year, monthIndex) {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
}

export function monthDiff(a, b) {
  if (a.valueOf() < b.valueOf()) return -monthDiff(b, a);
  const wholeMonthDiff = ((b.year() - a.year()) * 12) + (b.month() - a.month());
  const anchor = a.add(wholeMonthDiff, "month");
  const c = b.valueOf() - anchor.valueOf() < 0;
  const anchor2 = a.add(wholeMonthDiff + (c ? -1 : 1), "month");
  const result = -(wholeMonthDiff + ((b.valueOf() - anchor.valueOf()) / (c
    ? (anchor.valueOf() - anchor2.valueOf())
    : (anchor2.valueOf() - anchor.valueOf()))));
  return result === 0 ? 0 : result;
}
