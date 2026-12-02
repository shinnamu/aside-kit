const DAY_NAMES = Object.freeze({
  SU: 'Sunday',
  MO: 'Monday',
  TU: 'Tuesday',
  WE: 'Wednesday',
  TH: 'Thursday',
  FR: 'Friday',
  SA: 'Saturday'
});
const MONTH_NAMES = Object.freeze(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']);

function parseRrule(rrule) {
  const source = String(rrule ?? '').trim();
  const lines = source.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const rruleLine =
    lines.find((line) => /^RRULE:/i.test(line)) ??
    lines.find((line) => /(?:^|;)FREQ=/i.test(line)) ??
    source;
  const text = rruleLine.replace(/^RRULE:/i, '');
  const out = {};
  for (const part of text.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    out[part.slice(0, idx).trim().toUpperCase()] = part.slice(idx + 1).trim().toUpperCase();
  }
  return out;
}

function parseRruleDate(rrule) {
  const text = String(rrule ?? '');
  const match = /DTSTART(?:;[^:]*)?:([0-9]{8}T[0-9]{6})(Z?)/i.exec(text);
  if (!match) return null;
  const raw = match[1];
  const year = Number(raw.slice(0, 4));
  const month = Number(raw.slice(4, 6)) - 1;
  const day = Number(raw.slice(6, 8));
  const hour = Number(raw.slice(9, 11));
  const minute = Number(raw.slice(11, 13));
  const second = Number(raw.slice(13, 15));
  if (match[2] === 'Z') return new Date(Date.UTC(year, month, day, hour, minute, second));
  return new Date(year, month, day, hour, minute, second);
}

function dateFromInput(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function formatTimeLabel(date) {
  const hour24 = date.getHours();
  const minute = date.getMinutes();
  const hour = hour24 % 12 || 12;
  const suffix = hour24 < 12 ? 'AM' : 'PM';
  return minute === 0 ? `${hour}${suffix}` : `${hour}:${String(minute).padStart(2, '0')}${suffix}`;
}

export function formatDateLabel(date) {
  return `${MONTH_NAMES[date.getMonth()]} ${date.getDate()} ${formatTimeLabel(date)}`;
}

function plural(value, unit) {
  return value === 1 ? unit : `${unit}s`;
}

export function formatScheduleLabel(rruleValue, nextRunAtValue) {
  const rrule = parseRrule(rruleValue);
  const date = dateFromInput(nextRunAtValue) ?? parseRruleDate(rruleValue);
  const time = date ? formatTimeLabel(date) : '';
  const interval = Math.max(1, Number(rrule.INTERVAL ?? 1) || 1);
  const freq = String(rrule.FREQ ?? '').toUpperCase();
  const count = Number(rrule.COUNT ?? 0) || 0;

  if (count === 1) return date ? formatDateLabel(date) : null;
  if (!freq) return null;

  if (freq === 'DAILY') {
    if (interval === 1) return time ? `Everyday ${time}` : 'Everyday';
    return time ? `Every ${interval} days · next ${time}` : `Every ${interval} days`;
  }
  if (freq === 'WEEKLY') {
    const firstDay = String(rrule.BYDAY ?? '').split(',')[0].trim();
    const dayName = DAY_NAMES[firstDay] ?? 'week';
    if (dayName === 'week') return interval === 1 ? 'Every week' : `Every ${interval} weeks`;
    const every = interval === 1 ? `Every ${dayName}` : `Every ${interval} weeks on ${dayName}`;
    return time ? `${every} ${time}` : every;
  }
  if (freq === 'HOURLY') {
    const every = interval === 1 ? 'Every hour' : `Every ${interval} ${plural(interval, 'hour')}`;
    return time ? `${every} · next ${time}` : every;
  }
  if (freq === 'MINUTELY') {
    const every = interval === 1 ? 'Every minute' : `Every ${interval} ${plural(interval, 'minute')}`;
    return time ? `${every} · next ${time}` : every;
  }
  if (freq === 'MONTHLY') {
    const every = interval === 1 ? 'Every month' : `Every ${interval} months`;
    return time ? `${every} · next ${time}` : every;
  }
  if (freq === 'YEARLY') {
    const every = interval === 1 ? 'Every year' : `Every ${interval} years`;
    return time ? `${every} · next ${time}` : every;
  }
  return null;
}
