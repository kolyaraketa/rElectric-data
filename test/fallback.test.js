import assert from 'node:assert/strict';
import test from 'node:test';
import rows from './fixtures/december-fallback.json' with { type: 'json' };
import { advance, emptyState, FRESH_MS } from '../src/state.js';
import { validateCheckpoint } from '../src/checkpoint.js';
import { withScheduleImages } from '../src/schedule-images.js';
import { prepareScheduleChart } from '../src/schedule-chart.js';

const [primary, morning, shortened, extended, evening] = rows;
const step = (state, row) => advance(state, [row], Date.parse(row.at));
const initial = step(emptyState(), primary).state;
function next(row, id, minutes = 1) {
  const copy = structuredClone(row);
  copy.revision = copy.blob = id.repeat(40);
  copy.at = copy.json.lastUpdated = copy.json.lastUpdateStatus.at =
    new Date(Date.parse(row.at) + minutes * 60000).toISOString();
  return copy;
}

test('December 30 first-parent replay publishes actual fallback revisions without a provider clock', async () => {
  const now = Date.parse(evening.at);
  const first = step(initial, morning).state;
  assert.equal(first.schedule.source.revision, morning.revision);
  const shorter = step(first, shortened).state;
  assert.deepEqual(shorter.schedule.groups['GPV6.2'].intervals[0][2], [600, 1050]);
  const longer = step(shorter, extended).state;
  assert.deepEqual(longer.schedule.groups['GPV6.2'].intervals[0][2], [600, 1140]);
  assert.deepEqual(longer.events.filter(e => e.groups?.includes('GPV6.2')).slice(-3).map(e => e.revision),
    [morning.revision, shortened.revision, extended.revision]);
  assert.equal(step(longer, evening).state.lastId, longer.lastId);
  const result = await withScheduleImages(advance(emptyState(), [primary, morning, evening], now), now);
  const { state } = result;
  validateCheckpoint(state);
  assert.equal(state.schedule.source.revision, evening.revision);
  assert.equal(state.schedule.source.observedAt, evening.json.lastUpdated);
  assert.equal(state.schedule.source.updateKyiv, null);
  assert.equal(state.schedule.source.fallback, true);
  assert.equal(state.schedule.source.emergency, true);
  assert.deepEqual(state.schedule.groups['GPV6.2'].intervals, [[[0,390],[420,540],[600,1140],[1230,1440]],null]);
  assert.equal(state.schedule.groups['GPV6.2'].hash, first.schedule.groups['GPV6.2'].hash);
  assert.equal(state.images.days['2026-12-30'].revision, morning.revision);
  assert.match(JSON.stringify(prepareScheduleChart(state.schedule)), /Дані отримано: 30.12.2026, 17:25/);
  assert.equal(step(state, evening).changed, false);
  const duplicate = next(evening, 'a');
  const observed = step(state, duplicate).state;
  assert.equal(observed.lastId, state.lastId);
  assert.deepEqual(observed.scheduleVerification, state.scheduleVerification);
  assert.equal(observed.emergency.indicator.revision, duplicate.revision);
  const refresh = next(evening, 'b', 50);
  const verified = step(state, refresh).state;
  assert.equal(verified.scheduleVerification.revision, refresh.revision);
  assert.equal(verified.lastId, state.lastId);
  assert.deepEqual(step(verified, morning).state.schedule, state.schedule);
});

test('a newer emergency observation inside the refresh interval advances only emergency evidence', () => {
  const first = step(initial, morning).state;
  const row = next(morning, 'a', 10);
  const latest = step(first, row).state;
  assert.deepEqual(latest.scheduleVerification, first.scheduleVerification);
  assert.deepEqual(latest.emergency.indicator, { active: true, revision: row.revision, blob: row.blob, observedAt: row.at });
  assert.equal(latest.lastId, first.lastId);
  const restarted = JSON.parse(JSON.stringify(latest));
  assert.equal(advance(restarted, [], Date.parse(row.at)).changed, false);
  const invalid = next(row, 'b');
  invalid.json.lastUpdateStatus.ok = false;
  assert.deepEqual(step(latest, invalid).state.emergency.indicator, latest.emergency.indicator);
  const rejected = next(row, 'c', 2);
  rejected.json.fact.data = {};
  const result = step(latest, rejected).state;
  assert.equal(result.emergency.indicator.revision, rejected.revision);
  assert.deepEqual(result.scheduleVerification, first.scheduleVerification);
});

test('undated fallback needs successful recent same-day observations and complete regional hours', () => {
  for (const corrupt of [
    r => delete r.json.meta.fallback,
    r => r.json.meta.fallback = 'true',
    r => r.json.lastUpdateStatus.ok = false,
    r => r.json.lastUpdateStatus.at = primary.at,
    r => r.at = new Date(Date.parse(r.json.lastUpdated) + FRESH_MS).toISOString(),
    r => r.json.lastUpdated = new Date(Date.parse(r.at) + 1000).toISOString(),
    r => r.json.fact.update = 'invalid',
    r => r.json.meta.emergency = 'true',
    r => delete r.json.fact.data[r.json.fact.today]['GPV1.1'],
    r => r.json.fact.data[r.json.fact.today]['GPV6.2'][2] = 'maybe',
    r => r.json.fact.data[r.json.fact.today + 86400] = {},
    r => r.json.fact.data[r.json.fact.today - 86400] = {},
    r => r.json.lastUpdated = r.json.lastUpdateStatus.at = r.at = '2026-12-30T22:01:00Z',
  ]) {
    const row = structuredClone(morning);
    corrupt(row);
    const state = step(initial, row).state;
    assert.deepEqual(state.schedule, initial.schedule, String(corrupt));
    assert.deepEqual(state.scheduleVerification, initial.scheduleVerification);
  }
});

test('same-day primary floor survives fallback, duplicate hours and recovery', async () => {
  const dated = next(morning, 'a');
  delete dated.json.meta.fallback;
  delete dated.json.meta.emergency;
  dated.json.fact.update = '30.12.2026 08:50';
  const backup = next(dated, 'b');
  backup.json.meta = morning.json.meta;
  backup.json.fact.update = null;
  const recovered = next(dated, 'c', 4);
  const older = next(dated, 'd', 3);
  older.json.fact.update = '30.12.2026 08:49';
  const before = step(initial, dated).state;
  const { state } = await withScheduleImages(step(before, backup), Date.parse(backup.at));
  validateCheckpoint(state);
  assert.equal(state.schedule.source.updateKyiv, null);
  assert.equal(state.schedule.source.fallback, true);
  assert.deepEqual(step(state, older).state.schedule, state.schedule);
  const restored = await withScheduleImages(step(state, recovered), Date.parse(recovered.at));
  validateCheckpoint(restored.state);
  assert.equal(restored.state.schedule.hash, before.schedule.hash);
  assert.equal(restored.state.schedule.source.fallback, undefined);
  assert.equal(restored.state.schedule.source.updateKyiv, '2026-12-30T08:50:00');
});
