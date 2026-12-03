import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeSchedule, scheduleOrder } from '../src/schedule.js';

const epoch = iso => Date.parse(iso) / 1000;
const hours = Object.fromEntries(Array.from({ length: 24 }, (_, i) => [i + 1, 'yes']));
const fact = (today, tomorrow) => ({
  today, update: '25.10.2026 00:00', data: {
    [today]: { 'GPV6.2': { ...hours, 4: 'first', 24: 'second' } },
    [tomorrow]: { 'GPV6.2': { ...hours, 1: 'no' }, 'GPV1.1': {} },
  },
});
const today = epoch('2026-10-24T21:00:00Z');
const tomorrow = epoch('2026-10-25T22:00:00Z');
const now = Date.parse('2026-10-25T05:00:00Z');

test('keeps civil slots, DST ambiguity, midnight continuation and absent groups', () => {
  const { dates, groups } = normalizeSchedule(fact(today, tomorrow));
  assert.deepEqual(dates, ['2026-10-25', '2026-10-26']);
  assert.equal(Object.keys(groups).length, 12);
  assert.deepEqual(groups['GPV6.2'].intervals, [[[180, 210], [1410, 1440]], [[0, 60]]]);
  assert.deepEqual(groups['GPV6.2'].forecast, [[Date.parse('2026-10-25T21:30:00Z'), Date.parse('2026-10-25T23:00:00Z'), true]]);
  assert.equal(groups['GPV6.2'].forecastValid, false);
  assert.deepEqual(groups['GPV1.1'].intervals, [null, []]);
  assert.deepEqual(groups['GPV1.1'].complete, [false, false]);
});

test('does not invent a midnight restoration when tomorrow is missing', () => {
  const source = fact(today, tomorrow);
  delete source.data[tomorrow];
  source.data[today]['GPV6.2'][4] = 'maybe';
  const group = normalizeSchedule(source).groups['GPV6.2'];
  assert.deepEqual(group.intervals, [[[1410, 1440]], null]);
  assert.deepEqual(group.complete, [false, false]);
  assert.equal(group.forecast[0][2], false);
});

test('orders Kyiv dates and strictly validates source clocks', () => {
  const source = fact(today, tomorrow);
  const accepted = scheduleOrder(source, now);
  assert.deepEqual(accepted, { day: '2026-10-25', updated: '2026-10-25T00:00:00' });
  assert.equal(scheduleOrder({ ...source, update: '31.09.2026 00:00' }, now), null);
  assert.equal(scheduleOrder({ ...source, update: '25.10.2026 08:06' }, now), null);
  assert.equal(scheduleOrder({ ...source, update: '26.10.2026 00:00' }, now), null);
  assert.equal(scheduleOrder({ ...source, update: '24.10.2026 23:59' }, now, accepted), null);
  assert.deepEqual(scheduleOrder(source, now, accepted), accepted);
  assert.deepEqual(scheduleOrder({ ...source, update: null }, now), { day: accepted.day, updated: null });
  assert.equal(scheduleOrder({ ...source, update: null }, now, accepted), null);
});

test('midnight restoration requires positive evidence for the next first half-hour', () => {
  for (const [nextHours, known] of [[{}, false], [{ 2: 'yes' }, false], [{ 1: 'maybe' }, false],
    [{ 1: 'yes' }, true], [{ 1: 'second' }, true], [{ 1: 'first' }, false]]) {
    const input = fact(today, tomorrow);
    input.data[tomorrow]['GPV6.2'] = nextHours;
    const window = normalizeSchedule(input).groups['GPV6.2'].forecast[0];
    assert.equal(nextHours[1] === 'first' ? window[1] > tomorrow * 1000 : window[2] === known, true);
  }
});
