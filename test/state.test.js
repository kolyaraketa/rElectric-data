import assert from 'node:assert/strict';
import test from 'node:test';
import { hash } from '../src/schedule.js';
import { advance, emptyState, render, FRESH_MS } from '../src/state.js';

const start = Date.parse('2026-12-03T08:00:00Z');
const day = Date.parse('2026-12-02T22:00:00Z') / 1000;
const iso = ms => new Date(ms).toISOString();
const active = 'В Бучанському районі застосовуються екстрені відключення.';
const normal = 'В усій області діють стабілізаційні відключення.';
function observation(n, minute, text = active, slot = 'no', update = '03.12.2026 08:00') {
  const ms = start + minute * 60_000;
  const revision = n.toString(16).padStart(40, '0');
  return { revision, blob: revision, at: iso(ms), json: {
    regionId: 'kyiv-region', lastUpdated: iso(ms),
    lastUpdateStatus: { status: 'parsed', ok: true, code: 200, at: iso(ms) },
    meta: { schemaVersion: '1.0.0', contentHash: hash(slot), attentionHash: text ? hash(text) : null },
    fact: { today: day, update, data: { [day]: { 'GPV6.2': { 1: slot } } } },
    attention: text ? { text } : null,
  } };
}

test('separates the two hashes and skips telemetry-only publication', () => {
  const one = advance(emptyState(), [observation(1, 0)], start).state;
  assert.equal(one.emergency.districts.bucha, 'active');
  const duplicate = advance(one, [observation(2, 5)], start + 300_000);
  assert.equal(duplicate.changed, false);
  assert.equal(duplicate.state, one);
  const two = advance(one, [observation(2, 5), observation(3, 10, normal)], start + 600_000).state;
  assert.equal(two.schedule.hash, one.schedule.hash);
  const three = advance(two, [observation(4, 15, normal, 'yes')], start + 900_000).state;
  assert.equal(three.emergency.hash, two.emergency.hash);
  assert.deepEqual(three.events.map(event => [event.id, event.type]), [
    [1, 'schedule'], [2, 'emergency'], [3, 'emergency'], [4, 'schedule'],
  ]);
  assert.deepEqual(three.events[3].groups, ['GPV6.2']);
  assert.equal(render(three)['v1/snapshot.json'], render(structuredClone(three))['v1/snapshot.json']);
});

test('replays missing observations, failed parsing, clock regressions and explicit recovery', () => {
  const first = observation(1, 0);
  const missing = observation(2, 5, null);
  const stale = observation(3, 2, normal, 'yes');
  const failure = observation(4, 10, normal);
  Object.assign(failure.json.lastUpdateStatus, { status: 'error', ok: false, code: 422 });
  const recovery = observation(5, 15, normal);
  const run = rows => advance(emptyState(), rows, start + 900_000).state;
  const interim = run([first, missing, stale, failure]);
  assert.equal(interim.schedule.groups['GPV6.2'].intervals[0][0][1], 60);
  assert.equal(interim.emergency.districts.bucha, 'unknown');
  assert.equal(interim.events.filter(event => event.type === 'emergency').length, 1);
  const all = run([first, missing, stale, failure, recovery]);
  const split = advance(advance(emptyState(), [first, missing], start + 300_000).state,
    [stale, failure, recovery], start + 900_000).state;
  assert.deepEqual(all.events, split.events);
  assert.equal(all.emergency.districts.bucha, 'normal');
  assert.deepEqual(run([first, first, missing, stale, failure, recovery]).events, all.events);
});

test('continues past a malformed regional document and keeps the last accepted schedule', () => {
  const one = advance(emptyState(), [observation(1, 0)], start).state;
  const lost = { ...observation(2, 5), blob: null, json: null };
  const two = advance(one, [lost], start + 300_000).state;
  assert.equal(two.schedule.hash, one.schedule.hash);
  assert.equal(two.emergency.districts.bucha, 'unknown');
  const three = advance(two, [observation(3, 10, normal)], start + 600_000).state;
  assert.equal(three.emergency.districts.bucha, 'normal');
});

test('expires trusted evidence without a new upstream commit and ignores mismatched attention hashes', () => {
  const initial = advance(emptyState(), [observation(1, 0)], start).state;
  const expired = advance(initial, [], start + FRESH_MS).state;
  assert.equal(expired.emergency.districts.bucha, 'unknown');
  assert.equal(expired.emergency.evidence, 'expired');
  assert.deepEqual(expired.events, initial.events);
  assert.equal(advance(expired, [], start + FRESH_MS + 60_000).changed, false);
  const poisoned = observation(2, 5, normal);
  poisoned.json.meta.attentionHash = hash(active);
  const second = advance(initial, [poisoned], start + 300_000).state;
  assert.equal(second.emergency.districts.bucha, 'unknown');
});

test('advances a published deadline when a duplicate notice refreshed the evidence', () => {
  const first = advance(emptyState(), [observation(1, 0)], start).state;
  const same = observation(2, 5);
  const renewed = advance(first, [same], start + FRESH_MS).state;
  assert.equal(renewed.emergency.districts.bucha, 'active');
  assert.equal(renewed.emergency.validUntil, iso(start + FRESH_MS + 300_000));
  assert.deepEqual(renewed.events, first.events);
  const expired = advance(renewed, [], start + FRESH_MS + 300_000).state;
  assert.equal(expired.emergency.districts.bucha, 'unknown');
});

test('rejects older provider fetches with newer status clocks', () => {
  const first = observation(1, 5);
  const state = advance(emptyState(), [first], start + 300_000).state;
  const stale = observation(2, 8, normal);
  stale.json.lastUpdated = iso(start + 240_000);
  const next = advance(state, [stale], start + 480_000);
  assert.equal(next.state.emergency.districts.bucha, 'active');
  assert.equal(next.changed, false);
});

test('rejects impossible dates and provider observations from the future', () => {
  for (const observedAt of ['2026-02-30T08:00:00Z', iso(start + 60_000)]) {
    const unknown = observation(1, 0);
    unknown.json.lastUpdated = observedAt;
    assert.equal(advance(emptyState(), [unknown], start).state.emergency.districts.bucha, 'unknown');
  }
});

test('publishes time-scoped evidence when its Kyiv interval opens and expires', () => {
  const timed = observation(1, 0, '03.12 з 10:30 до 11:00 діють стабілізаційні відключення.');
  const initial = advance(emptyState(), [timed], start).state;
  assert.equal(initial.emergency.districts.bucha, 'unknown');
  const opened = advance(initial, [], start + 30 * 60_000).state;
  assert.equal(opened.emergency.districts.bucha, 'normal');
  const closed = advance(opened, [], start + 61 * 60_000).state;
  assert.equal(closed.emergency.districts.bucha, 'unknown');
  assert.deepEqual(advance(initial, [], start + 61 * 60_000).state.events, closed.events);
});

test('uses the notice date for undated cutoffs and resolves a future dated midnight', () => {
  const late = start + 13 * 60 * 60_000 + 50 * 60_000;
  const midnight = start + 14 * 60 * 60_000;
  const today = observation(1, (late - start) / 60_000, 'До 23:59 в усій області діють стабілізаційні відключення.');
  const first = advance(emptyState(), [today], late).state;
  assert.equal(first.emergency.districts.bucha, 'normal');
  assert.equal(advance(first, [], midnight).state.emergency.districts.bucha, 'unknown');
  const tomorrow = observation(1, (late - start) / 60_000, '04.12 з 00:00 до 01:00 діють стабілізаційні відключення.');
  const second = advance(emptyState(), [tomorrow], late).state;
  assert.equal(second.emergency.districts.bucha, 'unknown');
  assert.equal(advance(second, [], midnight).state.emergency.districts.bucha, 'normal');
});

test('uses the pre-fetch clock for the trailing timer and rejects future commits', () => {
  const initial = advance(emptyState(), [observation(1, 0)], start).state;
  const deadline = start + FRESH_MS;
  const before = advance(initial, [], deadline + 10, deadline - 1).state;
  assert.equal(before.emergency.districts.bucha, 'active');
  assert.deepEqual(before.events, initial.events);
  assert.throws(() => advance(initial, [observation(2, 5)], start), /upstream revision or clock/);
  const fresh = observation(2, 119);
  assert.equal(advance(initial, [fresh], deadline + 10, deadline - 1).state.emergency.districts.bucha, 'active');
});

test('retains a bounded event window while preserving the sequence', () => {
  const observations = Array.from({ length: 280 }, (_, i) => observation(i + 1, i, i % 2 ? active : normal));
  const state = advance(emptyState(), observations, start + 279 * 60_000).state;
  assert.equal(state.events.length, 128);
  assert.equal(state.events.at(-1).id, 280);
  assert.equal(state.events[0].id, 153);
  assert.equal(JSON.parse(render(state)['v1/events.json']).firstId, 153);
});

test('missing, failed and ambiguous evidence cannot end or restart a confirmed episode', () => {
  const error = observation(3, 10);
  error.json.lastUpdateStatus.ok = false;
  const rows = [observation(1, 0), observation(2, 5, null), error,
    observation(4, 15, 'Графіки можуть змінитися.'), observation(5, 20),
    observation(6, 25, normal), observation(7, 30)];
  const result = advance(emptyState(), rows, start + 1_800_000).state;
  assert.deepEqual(result.events.filter(event => event.type === 'emergency')
    .flatMap(event => event.changes).filter(([district]) => district === 'bucha'), [
    ['bucha', 'unknown', 'active'], ['bucha', 'active', 'normal'], ['bucha', 'normal', 'active'],
  ]);
});

test('a late visible revision and independent health expiry cannot duplicate activation', () => {
  const first = advance(emptyState(), [observation(1, 0)], start).state;
  const expired = advance(first, [], start + FRESH_MS).state;
  assert.equal(expired.emergency.evidence, 'expired');
  assert.equal(expired.emergency.confirmed.bucha, 'active');
  const late = observation(2, 119);
  const backfill = advance(expired, [late], start + FRESH_MS + 60_000).state;
  const ordered = advance(first, [late], start + FRESH_MS + 60_000).state;
  assert.deepEqual(backfill.events, ordered.events);
  assert.equal(backfill.emergency.districts.bucha, 'active');
});

test('loss of evidence around midnight does not re-date an unchanged notice', () => {
  const timed = 'До 23:59 в Бучанському районі застосовуються екстрені відключення.';
  const first = advance(emptyState(), [observation(1, 830, timed)], start + 830 * 60_000).state;
  const ambiguous = advance(first, [observation(2, 845, 'Графіки можуть змінитися.')], start + 845 * 60_000).state;
  assert.equal(ambiguous.emergency.districts.bucha, 'unknown');
  const restored = advance(ambiguous, [observation(3, 850, timed)], start + 850 * 60_000).state;
  assert.equal(restored.emergency.districts.bucha, 'unknown');
  assert.equal(restored.emergency.confirmed.bucha, 'active');
  assert.deepEqual(restored.events, first.events);
});

test('preserves accepted forecasts and verifies only structurally valid schedules', () => {
  const initial = advance(emptyState(), [observation(1, 0)], start).state;
  for (const bad of [null, [], {}, { [day]: false }, { [day]: { 'GPV6.2': [] } }, { [day]: { 'GPV6.2': { 1: {} } } }]) {
    const corrupt = observation(2, 5, normal);
    corrupt.json.fact.data = bad;
    const next = advance(initial, [corrupt], start + 300_000).state;
    assert.equal(next.schedule.hash, initial.schedule.hash);
    assert.deepEqual(next.scheduleVerification, initial.scheduleVerification);
  }
  const same = observation(3, 50);
  const verified = advance(initial, [same], start + 3_000_000).state;
  assert.equal(verified.schedule.source.revision, initial.schedule.source.revision);
  assert.equal(verified.scheduleVerification.revision, same.revision);
});

test('accepts changed equal-clock descendants and marks dated absence as withdrawal', () => {
  const first = observation(1, 0);
  const second = observation(2, 1, active, 'yes');
  second.json.lastUpdated = first.json.lastUpdated;
  second.json.lastUpdateStatus.at = first.json.lastUpdateStatus.at;
  const a = advance(emptyState(), [first, second], start + 60_000).state;
  assert.deepEqual(a.schedule.groups['GPV6.2'].intervals[0], []);
  assert.equal(a.schedule.source.revision, second.revision);
  const withdrawn = observation(3, 2, active);
  withdrawn.json.fact.data[day] = {};
  const b = advance(a, [withdrawn], start + 120_000).state;
  assert.deepEqual(b.events.at(-1).withdrawals, [['GPV6.2', '2026-12-03']]);
  assert.equal(b.schedule.groups['GPV6.2'].intervals[0], null);
});

test('keeps an older relative date anchor across evidence for another district', () => {
  const timed = 'До 23:59 в Бучанському районі діють екстрені відключення.';
  const initial = advance(emptyState(), [observation(1, 830, timed)], start + 830 * 60_000).state;
  const other = observation(2, 843, 'У Фастівському районі діють стабілізаційні відключення.');
  const resumed = advance(initial, [other, observation(3, 850, timed)], start + 850 * 60_000).state;
  assert.equal(resumed.emergency.districts.bucha, 'unknown');
  assert.equal(resumed.emergency.confirmed.bucha, 'active');
  assert.deepEqual(resumed.events, initial.events);
});

test('a confirmed cancellation lets an identical relative notice begin a new episode', () => {
  const timed = 'До 23:59 в Бучанському районі діють екстрені відключення.';
  const spoken = [observation(1, 830, timed), observation(2, 835, normal), observation(3, 850, timed)];
  const state = advance(emptyState(), spoken, start + 850 * 60_000).state;
  assert.deepEqual(state.events.filter(event => event.type === 'emergency').flatMap(event => event.changes)
    .filter(([district]) => district === 'bucha'), [
    ['bucha', 'unknown', 'active'], ['bucha', 'active', 'normal'], ['bucha', 'normal', 'active'],
  ]);
});

test('a dated source can withdraw tomorrow without interpreting the withdrawal as an all-on plan', () => {
  const first = observation(1, 0);
  const tomorrow = day + 86400;
  first.json.fact.data[tomorrow] = { 'GPV6.2': { 1: 'no' } };
  const second = observation(2, 5);
  const state = advance(emptyState(), [first, second], start + 300_000).state;
  assert.deepEqual(state.events.at(-1).withdrawals, [['GPV6.2', '2026-12-04']]);
  assert.deepEqual(state.schedule.groups['GPV6.2'].intervals, [[[0, 60]], null]);
});

test('a 23:59 parse first evaluated at midnight anchors the expired notice to the previous day', () => {
  const midnight = start + 14 * 60 * 60_000;
  const timed = 'До 23:59 у Бучанському районі діють екстрені відключення.';
  const prior = advance(emptyState(), [observation(1, 839, 'До 23:58 у Бучанському районі діють екстрені відключення.')],
    midnight - 60_000).state;
  const first = observation(2, 839, timed);
  first.at = iso(midnight);
  const initial = advance(prior, [first], midnight).state;
  assert.equal(initial.emergency.evidence, 'expired');
  assert.equal(initial.emergency.confirmed.bucha, 'unknown');
  assert.equal(initial.anchors.find(item => item.hash === hash(timed))?.at, midnight - 60_000);

  const repeated = observation(3, 841, timed);
  const recovered = advance(JSON.parse(JSON.stringify(initial)), [repeated], midnight + 60_000).state;
  assert.equal(recovered.emergency.districts.bucha, 'unknown');
  assert.equal(recovered.emergency.confirmed.bucha, 'unknown');
  assert.equal(recovered.emergency.evidence, 'expired');
  assert.deepEqual(recovered.events, initial.events);
});

test('ambiguous territorial and not-yet-introduced notices leave a confirmed order in place', () => {
  const first = advance(emptyState(), [observation(1, 0)], start).state;
  const next = advance(first, [
    observation(2, 5, 'Екстрені відключення діють поза межами Бучанського району.'),
    observation(3, 10, 'У Бучанському районі стабілізаційні відключення ще не були введені.'),
  ], start + 600_000).state;
  assert.equal(next.emergency.districts.bucha, 'unknown');
  assert.equal(next.emergency.confirmed.bucha, 'active');
  assert.deepEqual(next.events, first.events);
});
