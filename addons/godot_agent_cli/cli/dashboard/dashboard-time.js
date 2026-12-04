// Shared by the server and the immediate browser filter.
(() => {
  const day = 86_400_000;
  const minute = 60_000;
  const months = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');

  function stamp(y, m, d, h, n) {
    const value = Date.UTC(y, m - 1, d, h, n);
    const date = new Date(value);
    if (date.getUTCFullYear() !== y || date.getUTCMonth() + 1 !== m ||
        date.getUTCDate() !== d || date.getUTCHours() !== h || date.getUTCMinutes() !== n) return NaN;
    return value;
  }

  function parse(value, now, end) {
    if (!value?.trim()) return end ? now : now - day;
    const text = value.trim();
    const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?:Z)?)?$/i.exec(text);
    if (iso) {
      const [, year, month, date, hour, min] = iso;
      return stamp(+year, +month, +date, +(hour || 0), +(min || 0)) + (end ? (hour === undefined ? day : minute) - 1 : 0);
    }
    // Accept a short numeric or month-name date, with an optional leading
    // clock-independent year (after the day) or trailing year (after the time).
    const short = /^(\d{1,2}|[a-z]{3})(?:\/|-|\s+)(\d{1,2})(?:(?:\/|,?\s+)(\d{4}))?,?\s+(\d{1,2}):(\d{2})(?:\s+(\d{4}))?$/i.exec(text);
    if (!short) return NaN;
    const [, month, date, yearBefore, hour, min, yearAfter] = short;
    if (yearBefore && yearAfter) return NaN;
    const m = /^\d/.test(month) ? +month : months.findIndex(name => name.toLowerCase() === month.toLowerCase()) + 1;
    const y = new Date(now).getUTCFullYear();
    // Choose the closest actual date around New Year and leap days.
    const years = yearBefore || yearAfter ? [+(yearBefore || yearAfter)] : [y, y - 1, y + 1];
    const candidates = years.map(year => stamp(year, m, +date, +hour, +min)).filter(Number.isFinite);
    candidates.sort((a, b) => Math.abs(a - now) - Math.abs(b - now));
    return candidates[0] + (end ? minute - 1 : 0);
  }

  function range(from, to, now = Date.now()) {
    const through = parse(to, now, true);
    const start = parse(from, through || now, false);
    if (!Number.isFinite(start) || !Number.isFinite(through)) {
      throw new Error('Enter a UTC date and time such as Dec 04, 14:30. Add a year if needed.');
    }
    if (start > through) throw new Error('The end time precedes the start time.');
    return {start, through};
  }

  function label(value) {
    const date = new Date(value);
    return months[date.getUTCMonth()] + ' ' + date.getUTCDate() + ', ' + date.toISOString().slice(11, 16);
  }

  function matches(at, end, selection) {
    return at <= selection.through && end >= selection.start;
  }

  const time = {range, label, matches};
  if (typeof module === 'object') module.exports = time;
  else window.gdliTime = time;
})();
