import { createHash } from 'node:crypto';
import { boundaryResolver, dateFromEpoch, isoMillis, kyivDate, kyivWall, nextDay } from './time.js';

export const hash = value => createHash('sha256').update(value).digest('hex');
export const GROUPS = Array.from({ length: 12 }, (_, i) => `GPV${1 + Math.floor(i / 2)}.${1 + i % 2}`);
const validHours = new Set(['yes', 'no', 'first', 'second']);
const record = value => value != null && typeof value === 'object' && !Array.isArray(value);
const hourMap = value => record(value) && Object.entries(value)
  .every(([hour, slot]) => /^(?:[1-9]|1[0-9]|2[0-4])$/.test(hour) && typeof slot === 'string');

export function validScheduleUpdate(updated, day, asOf) {
  return typeof updated === 'string' && /^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d$/.test(updated)
    && isoMillis(updated + 'Z') != null && updated.slice(0, 10) <= day && updated <= kyivWall(asOf + 300_000);
}

export function scheduleOrder(fact, asOf, previous, fallbackObserved = null) {
  const day = dateFromEpoch(fact?.today);
  if (!day || day > kyivDate(asOf) || previous && day < previous.day) return null;
  const value = fact.update;
  if (fallbackObserved !== null) {
    if (value != null && value !== '' || day !== kyivDate(asOf) || day !== kyivDate(fallbackObserved)) return null;
    // Preserve the same-day primary watermark without attributing it to the fallback.
    return { day, updated: day === previous?.day ? previous.updated : null };
  }
  if (value == null || value === '') return previous ? null : { day, updated: null };
  const match = typeof value === 'string' && /^(\d\d)\.(\d\d)\.(20\d\d) (\d\d:\d\d)(?::(\d\d))?$/.exec(value);
  if (!match) return null;
  const [, d, m, y, hm, s = '00'] = match;
  const updated = `${y}-${m}-${d}T${hm}:${s}`;
  if (!validScheduleUpdate(updated, day, asOf)
    || previous?.updated && day === previous.day && updated < previous.updated) return null;
  return { day, updated };
}

function normalizeHours(hours) {
  if (!hours || typeof hours !== 'object' || Array.isArray(hours)) return { intervals: null, complete: false };
  const intervals = [];
  let complete = Object.keys(hours).length === 24;
  for (let h = 1; h <= 24; h++) {
    const value = hours[h];
    complete &&= validHours.has(value);
    if (!['no', 'first', 'second'].includes(value)) continue;
    const start = (h - 1) * 60 + (value === 'second' ? 30 : 0);
    const end = h * 60 - (value === 'first' ? 30 : 0);
    if (intervals.at(-1)?.[1] === start) intervals.at(-1)[1] = end;
    else intervals.push([start, end]);
  }
  return { intervals, complete };
}

export function normalizeSchedule(fact, fallback = false) {
  const day = dateFromEpoch(fact.today);
  const dates = [day, nextDay(day)];
  const data = fact.data;
  if (!record(data)) return null;
  const tomorrow = Object.keys(data).find(ts => ts !== String(fact.today) && dateFromEpoch(ts) === dates[1]);
  const keys = [String(fact.today), tomorrow].map(ts => ts != null && Object.hasOwn(data, ts) ? ts : null);
  if (keys.every(ts => ts == null)) return null;
  const dayData = keys.map(ts => ts == null ? null : data[ts]);
  if (fallback && (!keys[0] || Object.keys(data).length !== keys.filter(Boolean).length
    || keys.some((ts, i) => ts && (kyivWall(Number(ts) * 1000) !== dates[i] + 'T00:00:00'
      || Object.keys(dayData[i] ?? {}).length !== GROUPS.length)))) return null;
  if (keys.some((ts, i) => ts != null && (!record(dayData[i]) || GROUPS.some(group =>
    Object.hasOwn(dayData[i], group) && !hourMap(dayData[i][group]))))) return null;
  const boundary = boundaryResolver();
  const groups = Object.fromEntries(GROUPS.map(group => {
    const days = dayData.map(data => normalizeHours(data?.[group]));
    const intervals = days.map(day => day.intervals);
    const forecast = [];
    let forecastValid = true;
    for (const [i, day] of dates.entries()) {
      for (const [start, end] of intervals[i] ?? []) {
        const from = boundary(day, start);
        const to = boundary(day, end);
        if (from === null || to === null || to <= from) {
          forecastValid = false;
          continue;
        }
        const adjacent = dayData[i + 1]?.[group]?.[1];
        const known = end !== 1440 || adjacent === 'yes' || adjacent === 'second';
        if (forecast.at(-1)?.[1] === from) forecast.at(-1).splice(1, 2, to, known);
        else forecast.push([from, to, known]);
      }
    }
    const content = { intervals, complete: days.map(day => day.complete), forecastValid, forecast };
    return [group, { hash: hash(JSON.stringify([dates, content])), ...content }];
  }));
  if (fallback && Object.values(groups).some(group => keys.some((ts, i) => ts && !group.complete[i]))) return null;
  const any = dayData.map((data, i) => data == null ? null : GROUPS.some(group => groups[group].intervals[i]?.length));
  return { hash: hash(JSON.stringify([dates, any, GROUPS.map(group => groups[group].hash)])), dates, any, groups };
}
