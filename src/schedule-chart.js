import { GROUPS } from './schedule.js';
import { isoMillis, kyivWall, nextDay } from './time.js';

const dateLabel = new Intl.DateTimeFormat('uk-UA', { timeZone: 'UTC', day: 'numeric', month: 'long' });
const hasDates = schedule => Array.isArray(schedule?.dates) && schedule.dates.length === 2
  && schedule.dates.every(date => typeof date === 'string' && isoMillis(date + 'T00:00:00Z') != null)
  && schedule.dates[1] === nextDay(schedule.dates[0]);

export function slotsFor(schedule, group, index) {
  if (index < 0) return null;
  const plan = schedule.groups?.[group];
  const intervals = plan?.intervals?.[index];
  if (intervals === null && plan.complete?.[index] === false) return null;
  if (!Array.isArray(intervals) || typeof plan.complete?.[index] !== 'boolean') {
    throw new Error(`Invalid schedule for ${group} on ${schedule.dates[index]}`);
  }
  const slots = Array(48).fill(plan.complete[index] ? 'on' : 'unknown');
  let lastEnd = 0;
  for (const interval of intervals) {
    if (!Array.isArray(interval) || interval.length !== 2
      || !interval.every(value => Number.isInteger(value) && value % 30 === 0)
      || interval[0] < lastEnd || interval[1] <= interval[0] || interval[1] > 1440) {
      throw new Error(`Invalid outage interval for ${group} on ${schedule.dates[index]}`);
    }
    const [start, end] = interval;
    slots.fill('off', start / 30, end / 30);
    lastEnd = end;
  }
  return slots;
}

function halfHourChange(before, after) {
  if (before === 'on' && after === 'off') return 'added';
  if (before === 'off' && after === 'on') return 'cancelled';
  return null;
}

function displayClock(wall, separator) {
  return wall.slice(0, 10).split('-').reverse().join('.') + separator + wall.slice(11, 16);
}

function metadata({ source }) {
  const observed = isoMillis(source?.observedAt);
  const updated = source?.updateKyiv;
  if (observed == null || (updated !== null
    && (typeof updated !== 'string' || isoMillis(updated + 'Z') == null))) {
    throw new Error('Invalid schedule source clock');
  }
  const received = 'Дані отримано: ' + displayClock(kyivWall(observed), ', ');
  return updated === null ? received : 'Оновлення розкладу в джерелі: ' + displayClock(updated, ' ') + ' · ' + received;
}

export function prepareScheduleChart(schedule, { previous = null, group = 'GPV6.2', date = schedule?.dates?.[0] } = {}) {
  if (!hasDates(schedule) || !Array.isArray(schedule.any) || schedule.any.length !== 2
    || !schedule.any.every(value => value === null || typeof value === 'boolean')) {
    throw new Error('Expected an accepted Kyiv schedule');
  }
  if (previous !== null && !hasDates(previous)) throw new Error('Invalid previous schedule dates');
  if (group !== null && !GROUPS.includes(group)) throw new Error(`Unknown schedule group: ${group}`);

  function row(group, index, label) {
    const date = schedule.dates[index];
    const slots = slotsFor(schedule, group, index);
    const prior = slots && previous && slotsFor(previous, group, previous.dates.indexOf(date));
    const changes = slots?.map((slot, i) => halfHourChange(prior?.[i], slot)) ?? [];
    return { label, slots, changes };
  }

  if (group !== null) {
    const rows = schedule.dates.flatMap((date, i) => i === 0 || schedule.any[i] !== null
      ? [row(group, i, dateLabel.format(new Date(date)))] : []);
    return { group, title: 'Графік відключень (Київська обл.):', metadata: metadata(schedule), rows };
  }

  const index = schedule.dates.indexOf(date);
  if (index < 0) throw new Error(`Unknown schedule date: ${date}`);
  const rows = schedule.any[index] === null ? [{ label: null, slots: null, changes: [] }]
    : GROUPS.map(group => row(group, index, group.replace('GPV', 'Група ')));
  const title = `Графік відключень на ${dateLabel.format(new Date(date))} по всіх групах (Київська обл.)`;
  return { group, title, metadata: metadata(schedule), rows };
}
