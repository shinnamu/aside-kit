import test from 'node:test';
import assert from 'node:assert/strict';
import { formatScheduleLabel } from '../../pulse/schedule-label.mjs';

test('formats routine schedules in the Aside Settings style', () => {
  assert.equal(formatScheduleLabel('FREQ=DAILY', '2026-11-30T09:30:00'), 'Everyday 9:30AM');
  assert.equal(formatScheduleLabel('FREQ=WEEKLY;BYDAY=SU', '2026-12-06T20:00:00'), 'Every Sunday 8PM');
  assert.equal(formatScheduleLabel('FREQ=HOURLY;INTERVAL=3', '2026-11-30T15:00:00'), 'Every 3 hours · next 3PM');
  assert.equal(formatScheduleLabel('FREQ=DAILY;COUNT=1', '2026-12-01T10:00:00'), 'Dec 1 10AM');
  assert.equal(formatScheduleLabel('RRULE:FREQ=DAILY', '2026-11-30T09:00:00'), 'Everyday 9AM');
});

test('omits zero minutes and never emits a once badge or a middle dot after Everyday', () => {
  const everyday = formatScheduleLabel('FREQ=DAILY', '2026-11-30T09:00:00');
  const once = formatScheduleLabel('FREQ=DAILY;COUNT=1', '2026-12-01T10:00:00');
  assert.equal(everyday.includes('·'), false);
  assert.equal(everyday.includes('9:00'), false);
  assert.equal(/once/i.test(once), false);
});
test('parses multi-line DTSTART plus RRULE routine strings from the live Aside database shape', () => {
  const weekly = 'DTSTART;TZID=America/New_York:20261109T110000\nRRULE:FREQ=WEEKLY;BYDAY=MO';
  const daily = 'DTSTART;TZID=UTC:20261130T093000\nRRULE:FREQ=DAILY';
  const hourlyWithoutPrefix = 'DTSTART:20261130T150000\nFREQ=HOURLY;INTERVAL=3';
  assert.equal(formatScheduleLabel(weekly), 'Every Monday 11AM');
  assert.equal(formatScheduleLabel(daily), 'Everyday 9:30AM');
  assert.equal(formatScheduleLabel(hourlyWithoutPrefix), 'Every 3 hours · next 3PM');
});
