/** Local calendar scheduling with IANA rules, including folds, gaps and removed local dates. */
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const formatters = new Map();

function formatter(timeZone) {
  if (typeof timeZone !== 'string' || !timeZone || timeZone.length > 100) throw new RangeError('invalid_time_zone');
  let fmt = formatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-GB', {
      timeZone, calendar: 'iso8601', numberingSystem: 'latn', hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
    });
    if (formatters.size >= 128) formatters.delete(formatters.keys().next().value);
    formatters.set(timeZone, fmt);
  }
  return fmt;
}

function localMinute(epoch, fmt) {
  const parts = {};
  for (const {type,value} of fmt.formatToParts(epoch)) {
    if (type !== 'literal') parts[type] = Number(value);
  }
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
}
const dayText = stamp => new Date(stamp).toISOString().slice(0, 10);

export function occurrenceDay(epochMs, timeZone) {
  return dayText(localMinute(epochMs, formatter(timeZone)));
}

function firstOccurrence(wall, fmt) {
  const offsets = new Set([-2 * DAY, 0, 2 * DAY].map(delta => localMinute(wall + delta, fmt) - (wall + delta)));
  const possible = [...offsets].map(offset => wall - offset).sort((a,b) => a - b);
  const exact = possible.find(stamp => localMinute(stamp, fmt) === wall);
  if (exact !== undefined) return exact; // On a fall-back day use the earlier occurrence.

  // A forward offset jump removed the requested minute. Find the first real minute after the gap.
  let left = possible[0], right = possible.at(-1);
  if (!(localMinute(left, fmt) < wall && localMinute(right, fmt) > wall)) return null;
  while (right - left > MINUTE) {
    const mid = left + Math.floor((right - left) / (2 * MINUTE)) * MINUTE;
    if (localMinute(mid, fmt) >= wall) right = mid; else left = mid;
  }
  return dayText(localMinute(right, fmt)) === dayText(wall) ? right : null;
}

/** Strictly after epoch-ms `after`, skipping local dates already attempted in this subscription. */
export function nextReminderAt({ time, timeZone, after, lastDay }) {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time) || !Number.isFinite(after)) throw new RangeError('invalid_reminder_schedule');
  const fmt = formatter(timeZone);
  const [hour, minute] = time.split(':').map(Number);
  const today = Math.floor(localMinute(after, fmt) / DAY) * DAY;
  for (let n = 0; n < 6; n++) {
    const local = today + n * DAY;
    if (lastDay && dayText(local) <= lastDay) continue;
    const stamp = firstOccurrence(local + (hour * 60 + minute) * MINUTE, fmt);
    if (stamp !== null && stamp > after) return stamp;
  }
  throw new RangeError('invalid_reminder_day');
}

export function isMailbox(value) {
  return typeof value === 'string' && value.length <= 254 && /^[^\s<>,;@"\\]+@[^\s<>,;@"\\]+\.[^\s<>,;@"\\]+$/.test(value);
}
function secureUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch { return false; }
}
export function deliveryConfigured(env = process.env) {
  return Boolean(env.PRACTICE_REMINDERS_POOL_ID && env.PRACTICE_REMINDERS_TABLE &&
    isMailbox(env.PRACTICE_REMINDERS_FROM) && secureUrl(env.PRACTICE_REMINDERS_APP_URL) &&
    secureUrl(env.PRACTICE_REMINDERS_UNSUBSCRIBE_URL));
}
