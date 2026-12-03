import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { GROUPS, normalizeSchedule, scheduleOrder } from '../src/schedule.js';

const repo = process.argv[2];
if (!repo) throw new Error('Usage: node scripts/parity.js RELECTRIC_GIT');
const revision = '8ef4be5fbe31964abb4b76aea5222a1d785f3b7e';
const read = path => execFileSync('git', ['-C', repo, 'show', `${revision}:${path}`], { encoding: 'utf8' });
const asModule = code => `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
const sourceOrder = asModule(read('src/source-order.js'));
const { scheduleSourceDay, kyivWallTime, compareSources, parseSourceTimestamp } = await import(sourceOrder);
const { computeOutageWindows, isDatedDeviationSnapshot } = await import(asModule(
  read('src/schedule-windows.js').replace('./source-order.js', sourceOrder)));
const index = read('src/index.js');
function functions(from, to) {
  const start = index.indexOf(`function ${from}(`);
  const end = index.indexOf(`function ${to}(`, start);
  assert.ok(start !== -1 && end > start);
  return index.slice(start, end).replace(/async $/, '');
}
const { extract, project, makeBoundary, anyGroup } = new Function(
  'scheduleSourceDay', 'kyivWallTime', 'computeOutageWindows',
  functions('extractGroupSchedule', 'generateDayBlocks') +
  functions('nextCalendarDate', 'getDeviationSchedule') +
  functions('deviationWindowsFromSnapshot', 'nearestDeviationWindow') +
  `return {
    extract(json, SCHEDULE_GROUP) { return (${functions('extractGroupSchedule', 'hasNewMidnightOutage').trim()})(json); },
    project: deviationWindowsFromSnapshot, makeBoundary: createScheduleBoundaryResolver, anyGroup: anyGroupHasOutageWindows,
  };`
)(scheduleSourceDay, kyivWallTime, computeOutageWindows);

const fixtures = [
  ...JSON.parse(read('tests/helpers/historical-schedule-revisions.json')).filter(row => row.json).map(row => row.json),
  JSON.parse(read('tests/helpers/historical-schedule-content-change.json')).json,
  JSON.parse(read('tests/helpers/historical-schedule-2026-10-13.json')),
];
const real = fixtures.length;
const full = Object.fromEntries(Array.from({ length: 24 }, (_, h) => [h + 1, 'no']));
const epoch = value => Date.parse(value) / 1000;
for (const [today, tomorrow, hour] of [
  [epoch('2026-03-28T22:00:00Z'), epoch('2026-03-29T21:00:00Z'), 4],
  [epoch('2026-10-24T21:00:00Z'), epoch('2026-10-25T22:00:00Z'), 4],
]) {
  fixtures.push({ fact: { today, data: { [today]: { 'GPV1.1': full, 'GPV6.2': { [hour]: 'first', 24: 'second' } },
    [tomorrow]: { 'GPV1.1': full, 'GPV6.2': { 1: 'second', 2: 'first', 8: 'maybe' }, 'GPV5.1': {} } } } });
}
fixtures.push({ fact: { today: epoch('2026-10-24T21:00:00Z'), data: {
  [epoch('2026-10-24T21:00:00Z')]: { 'GPV6.2': { 24: 'second' } },
} } });

for (const json of fixtures) {
  const ours = normalizeSchedule(json.fact);
  for (const group of GROUPS) {
    const original = extract(json, group);
    const snapshot = {};
    for (const [i, role] of ['today', 'tomorrow'].entries()) {
      const data = original?.[role];
      assert.deepEqual(ours.groups[group].intervals[i], data ? computeOutageWindows(data.hours)
        .map(w => [w.startH * 60 + w.startM, w.endH * 60 + w.endM]) : null);
      if (!data) continue;
      assert.equal(ours.dates[i], scheduleSourceDay(data.ts));
      assert.equal(ours.any[i], anyGroup(json, data.ts));
      snapshot[`schedule_${role}`] = JSON.stringify(data.hours);
      snapshot[`schedule_${role}_ts`] = data.ts;
      assert.equal(ours.groups[group].complete[i], isDatedDeviationSnapshot({
        schedule_today: JSON.stringify(data.hours), schedule_today_ts: data.ts,
      }));
    }
    // The original's undated-today fallback uses the runtime clock. Supply the
    // known date without supplying hours to isolate its window semantics.
    snapshot.schedule_today_ts ??= json.fact.today;
    const expected = project(snapshot, makeBoundary());
    assert.deepEqual(ours.groups[group].forecast, expected.windows.map(w => [w.startMs, w.endMs, w.restorationKnown]));
    assert.equal(ours.groups[group].forecastValid, expected.valid);
  }
}

const day = '2026-10-25';
const today = epoch('2026-10-24T21:00:00Z');
const asOf = Date.parse('2026-10-25T10:00:00Z');
const prev = { day, updated: '2026-10-25T08:00:00' };
const previous = { identity: 'a', revision: 'a', day,
  timestamp: { kind: 'valid', wall: prev.updated } };
const clocks = [null, 'invalid', '26.10.2026 00:00', '25.10.2026 07:59', '25.10.2026 08:00', '25.10.2026 08:01'];
for (const update of clocks) {
  const timestamp = parseSourceTimestamp(update);
  if (timestamp.wall > kyivWallTime(asOf + 300_000)) timestamp.kind = 'invalid';
  const original = compareSources(previous, { identity: 'b', revision: 'b', day, timestamp }, 'ahead');
  assert.equal(Boolean(scheduleOrder({ today, update }, asOf, prev)), original.decision === 'newer');
}
console.log(JSON.stringify({ revision, historicalFixtures: real, edgeFixtures: fixtures.length - real,
  groupComparisons: fixtures.length * GROUPS.length, orderingComparisons: clocks.length }));
