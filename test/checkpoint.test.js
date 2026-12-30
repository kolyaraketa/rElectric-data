import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cursorDecision, validateCheckpoint } from '../src/checkpoint.js';
import { claimDelivery, scanConsumer } from '../src/consumer.js';
import { advance, emptyState, render } from '../src/state.js';
import { hash } from '../src/schedule.js';

const when = Date.parse('2026-12-03T08:00:00Z');
const iso = ms => new Date(ms).toISOString();
const stream = 'd62c3a91-8b64-4752-8d13-4dfda44b9283';
const other = '4e56b29e-2a68-4cb1-9a9d-5d63bd4cb2c0';
const day = Date.parse('2026-12-02T22:00:00Z') / 1000;
function row(id, active = true) {
  const revision = id.toString(16).padStart(40, '0');
  const at = iso(when + id * 1000);
  const text = active ? 'У Бучанському районі діють екстрені відключення.' : 'В області діють стабілізаційні відключення.';
  return { revision, blob: revision, at, json: { regionId: 'kyiv-region', lastUpdated: at,
    meta: { schemaVersion: '1.0.0', attentionHash: hash(text) }, attention: { text },
    lastUpdateStatus: { at, status: 'parsed', ok: true, code: 200 },
    fact: { today: day, update: '03.12.2026 08:00', data: { [day]: { 'GPV6.2': { 1: active ? 'no' : 'yes' } } } } } };
}
const take = (state, observations) => advance(state, observations, when + Number.parseInt(observations.at(-1).revision, 16) * 1000).state;
const view = (state, commit = 'a'.repeat(40)) => {
  const files = render(state);
  return { snapshot: JSON.parse(files['v1/snapshot.json']), events: JSON.parse(files['v1/events.json']), commit };
};
const mark = (state, commit = 'a'.repeat(40)) => ({
  streamId: state.streamId, generation: state.generation, lastEventId: state.lastId,
  eventDigest: state.lastDigest, publishedAt: state.publishedAt, commit,
});

test('checks ring continuity, checkpoint clocks, event payload references and snapshot agreement', () => {
  const state = take(emptyState(stream), [row(1), row(2, false)]);
  assert.doesNotThrow(() => validateCheckpoint(state));
  for (const damage of [
    value => value.lastId++,
    value => { value.events[1].id++; },
    value => { value.events[1].at = '2026-12-03T08:00:00Z'; },
    value => { value.events[0].groups.push('fake'); },
    value => { value.logicalAt = NaN; },
    value => { delete value.payloads[value.events[0].payload]; },
    value => { value.payloads[value.events[0].payload] = '{}'; },
    value => { value.emergency.confirmed.bucha = 'partial'; },
  ]) {
    const corrupted = structuredClone(state);
    damage(corrupted);
    assert.throws(() => validateCheckpoint(corrupted), /Invalid publication checkpoint/);
  }
  const files = render(state);
  for (const event of state.events) {
    const bytes = files[`v1/payloads/${event.payload}.json`];
    assert.equal(hash(bytes), event.payload);
    assert.equal(JSON.parse(bytes).source.revision, event.revision);
  }
});

test('detects stream replacement, rollback, same-generation conflict and retention gaps', () => {
  const first = take(emptyState(stream), [row(1)]);
  const next = take(first, [row(2, false)]);
  const t = when + 3000;
  assert.equal(cursorDecision(null, view(first), t).status, 'baseline');
  assert.equal(cursorDecision(mark(first), view(first), t).status, 'current');
  assert.equal(cursorDecision(mark(first), view(next, 'b'.repeat(40)), t).status, 'advance');
  assert.equal(cursorDecision(mark(next), view(first), t).status, 'rollback');
  assert.equal(cursorDecision({ ...mark(first), publishedAt: iso(when + 2900) },
    view(next, 'b'.repeat(40)), t).status, 'rollback');
  assert.equal(cursorDecision(mark(first), view(first, 'b'.repeat(40)), t).status, 'conflict');
  assert.equal(cursorDecision(mark(first), view(take(emptyState(other), [row(1)])), t).status, 'replacement');
  const retained = take(next, Array.from({ length: 160 }, (_, i) => row(3 + i, i % 2 === 0)));
  const resync = cursorDecision(mark(first), view(retained, 'c'.repeat(40)), when + 180_000);
  assert.equal(resync.status, 'gap');
  assert.deepEqual(resync.notifications, []);
  const queued = cursorDecision(mark(first), view(next, 'b'.repeat(40)), t);
  assert.equal(queued.pending.length, 1);
  const gap = cursorDecision(queued.cursor, view(retained, 'c'.repeat(40)), when + 180_000, queued.pending);
  assert.deepEqual(gap.pending, []);
  assert.deepEqual(gap.cursor.baselines, {});
  assert.equal(Object.keys(retained.payloads).length, 128);
});

test('advance allows only recent events still current in the pinned snapshot', () => {
  const first = take(emptyState(stream), [row(1)]);
  const next = take(first, [row(2, false), row(3)]);
  const result = cursorDecision(mark(first), view(next, 'b'.repeat(40)), when + 4000);
  assert.equal(result.status, 'advance');
  assert.deepEqual(result.notifications, []);
  const cancellation = take(first, [row(2, false)]);
  assert.deepEqual(cursorDecision(mark(cancellation), view(take(cancellation, [row(3)]), 'b'.repeat(40)), when + 4000)
    .notifications.map(notice => notice.change), [['bucha', 'normal', 'active']]);
  assert.equal(cursorDecision(mark(first), view(next, 'b'.repeat(40)), when + 60 * 60_000).notifications.length, 0);
  const corrupt = view(next, 'b'.repeat(40));
  corrupt.events.events[1].changes = [];
  assert.equal(cursorDecision(mark(first), corrupt, when + 4000).status, 'invalid');
});

const snapshotOnly = (state, letter) => {
  const { snapshot, commit } = view(state, letter.repeat(40));
  return { snapshot, commit };
};
const failedRow = id => {
  const result = row(id);
  result.json.lastUpdateStatus.ok = false;
  return result;
};
const restart = decision => JSON.parse(JSON.stringify({ cursor: decision.cursor, pending: decision.pending }));

test('consumers that observe or skip a failure recover the same activation without fetching an unchanged ring', () => {
  const baseline = take(emptyState(stream), [row(1, false)]);
  const active = take(baseline, [row(2)]);
  const failure = take(active, [failedRow(3)]);
  const recovered = take(failure, [row(4)]);
  const firstReady = cursorDecision(mark(baseline), view(active, 'f'.repeat(40)), when + 2000);
  assert.equal(firstReady.notifications.length, 1);
  const rechecked = cursorDecision(firstReady.cursor, snapshotOnly(failure, 'b'), when + 3000, firstReady.pending);
  assert.deepEqual(rechecked.notifications, []);
  assert.deepEqual(rechecked.pending, firstReady.pending);

  const blocked = cursorDecision(mark(baseline), view(failure, 'b'.repeat(40)), when + 3000);
  assert.equal(blocked.status, 'advance');
  assert.deepEqual(blocked.notifications, []);
  assert.equal(blocked.pending.length, 1);
  const saved = restart(blocked);
  const seen = cursorDecision(saved.cursor, snapshotOnly(recovered, 'c'), when + 4000, saved.pending);
  const skipped = cursorDecision(mark(baseline), view(recovered, 'c'.repeat(40)), when + 4000);
  assert.equal(seen.status, 'advance');
  assert.deepEqual(seen.notifications, skipped.notifications);
  assert.deepEqual(seen.notifications.map(notice => notice.change), [['bucha', 'normal', 'active']]);
  assert.deepEqual(seen.pending, skipped.pending);

  const ready = restart(seen);
  assert.deepEqual(cursorDecision(ready.cursor, snapshotOnly(recovered, 'c'), when + 5000, ready.pending)
    .notifications, seen.notifications);
  assert.deepEqual(cursorDecision({ ...ready.cursor, baselines: {} }, snapshotOnly(recovered, 'c'), when + 5000, [])
    .notifications, []);
});

test('expired evidence defers a recent activation until fresh coverage arrives', () => {
  const baseline = take(emptyState(stream), [row(1, false)]);
  const timed = row(2);
  timed.json.attention.text = 'До 10:00 у Бучанському районі діють екстрені відключення.';
  timed.json.meta.attentionHash = hash(timed.json.attention.text);
  const active = take(baseline, [timed]);
  const deferred = cursorDecision(mark(baseline), view(active, 'b'.repeat(40)), when + 65_000);
  assert.deepEqual(deferred.notifications, []);
  assert.equal(deferred.pending.length, 1);
  const fresh = take(active, [row(70)]);
  const ready = cursorDecision(deferred.cursor, snapshotOnly(fresh, 'c'), when + 70_000, deferred.pending);
  assert.equal(ready.notifications.length, 1);
  const obsolete = cursorDecision(deferred.cursor, snapshotOnly(fresh, 'c'), when + 15 * 60_000 + 2000, deferred.pending);
  assert.deepEqual(obsolete.notifications, []);
  assert.deepEqual(obsolete.pending, []);
});

test('a pending activation cannot survive a superseding episode or reappear after restart', () => {
  const baseline = take(emptyState(stream), [row(1, false)]);
  const failure = take(baseline, [row(2), failedRow(3)]);
  const pending = restart(cursorDecision(mark(baseline), view(failure, 'b'.repeat(40)), when + 3000));
  const partial = row(4);
  partial.json.attention.text = 'У частині Бучанського району діють екстрені відключення.';
  partial.json.meta.attentionHash = hash(partial.json.attention.text);
  const superseded = take(failure, [partial, failedRow(5)]);
  const stillPending = restart(cursorDecision(pending.cursor, view(superseded, 'c'.repeat(40)), when + 5000, pending.pending));
  assert.deepEqual(stillPending.pending.map(notice => notice.change), [['bucha', 'active', 'partial']]);
  const cancelled = take(superseded, [row(6, false)]);
  const applied = cursorDecision(stillPending.cursor, view(cancelled, 'd'.repeat(40)), when + 6000, stillPending.pending);
  assert.deepEqual(applied.pending, []);
  assert.deepEqual(applied.notifications, []);

  const reopened = take(cancelled, [row(7)]);
  const fresh = cursorDecision(applied.cursor, view(reopened, 'e'.repeat(40)), when + 7000, applied.pending);
  assert.equal(fresh.notifications.length, 1);
  assert.ok(fresh.notifications[0].event.id > pending.pending[0].event.id);
});

test('snapshot-only scans require the same event high-water digest and preserve integrity checks', () => {
  const first = take(emptyState(stream), [row(1)]);
  const now = when + 60 * 60_000 + 1000;
  const heartbeat = advance(first, [], now).state;
  const latest = snapshotOnly(heartbeat, 'b');
  assert.equal(cursorDecision(mark(first), latest, now).status, 'advance');
  assert.equal(cursorDecision(mark(heartbeat, 'b'.repeat(40)), latest, now).status, 'current');
  assert.equal(cursorDecision(mark(heartbeat, 'c'.repeat(40)), latest, now).status, 'conflict');
  assert.equal(cursorDecision(mark(heartbeat), snapshotOnly(first, 'a'), now).status, 'rollback');
  assert.equal(cursorDecision({ ...mark(first), streamId: other }, latest, now).status, 'replacement');
  assert.equal(cursorDecision({ ...mark(first), eventDigest: 'b'.repeat(64) }, latest, now).status, 'conflict');
  assert.equal(cursorDecision(mark(first), snapshotOnly(take(first, [row(2, false)]), 'b'), now).status, 'invalid');
  const damaged = view(heartbeat, 'b'.repeat(40));
  damaged.events.firstId++;
  assert.equal(cursorDecision(mark(first), damaged, now).status, 'invalid');
});

test('recovered schedule order timestamps use the same canonical Kyiv checks as live updates', () => {
  const state = take(emptyState(stream), [row(1)]);
  assert.doesNotThrow(() => validateCheckpoint(state));
  for (const updated of [undefined, null, false, {}, '9999-01-01T00:00:00', '2026-02-30T08:00:00',
    '2026-12-03T10:06:00', '2026-12-04T00:00:00', '2026-12-03T08:00:00Z', '2026-12-03T24:00:00']) {
    assert.throws(() => validateCheckpoint({ ...state, order: { ...state.order, updated } }), /Invalid publication checkpoint/);
  }
  const undated = row(1);
  delete undated.json.fact.update;
  assert.doesNotThrow(() => validateCheckpoint(take(emptyState(stream), [undated])));
});

const minute = n => when + n * 60_000;
function expiryTimeline() {
  const baseline = take(emptyState(stream), [row(1, false)]);
  const active = take(baseline, [row(60)]);
  const failure = take(active, [failedRow(120)]);
  const cancellation = take(failure, [row(17 * 60, false)]);
  return { baseline, active, failure, cancellation };
}

test('an undelivered activation coalesces with cancellation whether or not the expiry poll is observed', () => {
  const { baseline, failure, cancellation } = expiryTimeline();
  const blocked = cursorDecision(mark(baseline), view(failure, 'b'.repeat(40)), minute(2));
  assert.deepEqual(blocked.notifications, []);
  const [{ event }] = blocked.pending;
  const expiration = { eventId: event.id, district: 'bucha', at: iso(minute(16)) };

  const expired = cursorDecision(blocked.cursor, snapshotOnly(failure, 'b'), minute(16), blocked.pending);
  assert.deepEqual(expired.pending, []);
  assert.deepEqual(expired.notifications, []);

  const latest = view(cancellation, 'c'.repeat(40));
  const saved = restart(expired);
  const polled = cursorDecision(saved.cursor, latest, minute(17), saved.pending);
  const skipped = cursorDecision(blocked.cursor, latest, minute(17), blocked.pending);
  assert.deepEqual(skipped.notifications, []);
  assert.deepEqual(polled.notifications, []);
  assert.deepEqual(expired.expired, [expiration]);
  assert.deepEqual(expired.cursor.baselines, { bucha: 'normal' });
  assert.deepEqual(polled.pending, []);
  assert.deepEqual(polled.expired, []);
  assert.deepEqual(skipped.expired, [expiration]);
  assert.deepEqual(polled.cursor, skipped.cursor);
  assert.deepEqual(polled.cursor.baselines, {});
  assert.deepEqual(cursorDecision(mark(baseline), latest, minute(17)), skipped);

  const earlier = take(failure, [row(15 * 60, false)]);
  const supersededBeforeCutoff = cursorDecision(blocked.cursor, view(earlier, 'c'.repeat(40)), minute(17), blocked.pending);
  assert.deepEqual(supersededBeforeCutoff.expired, []);
  assert.deepEqual(supersededBeforeCutoff.notifications, []);

  const reopened = view(take(cancellation, [row(18 * 60)]), 'd'.repeat(40));
  for (const decision of [polled, skipped]) {
    const saved = restart(decision);
    const next = cursorDecision(saved.cursor, reopened, minute(18), saved.pending);
    assert.deepEqual(next.notifications.map(notice => notice.change), [['bucha', 'normal', 'active']]);
  }
});

test('eligibility ends exactly at 15 minutes and expiration is reported once after restart', () => {
  const { baseline, active } = expiryTimeline();
  const ready = cursorDecision(mark(baseline), view(active, 'b'.repeat(40)), minute(1));
  const latest = snapshotOnly(active, 'b');
  const before = cursorDecision(ready.cursor, latest, minute(16) - 1, ready.pending);
  assert.equal(before.notifications.length, 1);
  assert.deepEqual(before.expired, []);
  const cutoff = cursorDecision(before.cursor, latest, minute(16), before.pending);
  assert.deepEqual(cutoff.notifications, []);
  assert.deepEqual(cutoff.pending, []);
  assert.deepEqual(cutoff.expired, [{ eventId: ready.pending[0].event.id, district: 'bucha', at: iso(minute(16)) }]);
  const saved = restart(cutoff);
  const after = cursorDecision(saved.cursor, latest, minute(16) + 1, saved.pending);
  assert.deepEqual(after.notifications, []);
  assert.deepEqual(after.expired, []);
  assert.deepEqual(after.cursor.baselines, { bucha: 'normal' });
});

test('a successfully delivered activation still has a notification-worthy cancellation', () => {
  const { baseline, active, failure, cancellation } = expiryTimeline();
  const ready = cursorDecision(mark(baseline), view(active, 'b'.repeat(40)), minute(1));
  assert.equal(ready.notifications.length, 1);
  const delivered = restart({ cursor: { ...ready.cursor, baselines: {} }, pending: [] });
  const polled = cursorDecision(delivered.cursor, snapshotOnly(failure, 'c'), minute(16), delivered.pending);
  assert.deepEqual(polled.expired, []);
  for (const decision of [polled, delivered]) {
    const saved = restart(decision);
    const next = cursorDecision(saved.cursor, view(cancellation, 'd'.repeat(40)), minute(17), saved.pending);
    assert.deepEqual(next.notifications.map(notice => notice.change), [['bucha', 'active', 'normal']]);
  }
});

function consumerStore(saved = { state: { consumerRevision: 0, cursor: null, pending: [] }, intents: {} }) {
  let record = structuredClone(saved);
  return {
    read: () => structuredClone(record.state),
    saved: () => JSON.parse(JSON.stringify(record)),
    commit(expected, state, intent) {
      if (record.state.consumerRevision !== expected) return 'stale';
      assert.equal(state.consumerRevision, expected + 1);
      if (intent && Object.hasOwn(record.intents, intent.key)) return 'duplicate';
      const intents = intent ? { ...record.intents, [intent.key]: intent } : record.intents;
      record = structuredClone({ state, intents });
      return 'committed';
    },
  };
}

async function beforeClaim() {
  const { baseline, active, cancellation } = expiryTimeline();
  const store = consumerStore();
  const boot = await scanConsumer(store, store.read(), view(baseline), when + 1000);
  assert.equal(boot.status, 'baseline');
  assert.equal(boot.consumerRevision, 1);
  const scan = await scanConsumer(store, store.read(), view(active, 'b'.repeat(40)), minute(1));
  assert.equal(scan.status, 'advance');
  const [{ event }] = scan.notifications;
  return { store, active, cancellation, target: { eventId: event.id, district: 'bucha' } };
}

test('a scan computed before a delivery claim cannot restore the baseline or suppress cancellation', async () => {
  const { store, active, cancellation, target } = await beforeClaim();
  const latest = snapshotOnly(active, 'b');
  const held = store.read();
  let finishPoll;
  const paused = { commit(...args) {
    return new Promise(resolve => { finishPoll = () => resolve(store.commit(...args)); });
  } };
  const stalePoll = scanConsumer(paused, held, latest, minute(2));

  const claim = await claimDelivery(store, store.read(), latest, minute(2), target);
  assert.equal(claim.status, 'claimed');
  const claimed = store.saved();
  assert.equal(claimed.state.consumerRevision, held.consumerRevision + 1);
  assert.equal(claimed.state.cursor.generation, held.cursor.generation);
  assert.deepEqual(claimed.state.cursor.baselines, {});
  assert.deepEqual(claimed.state.pending, []);
  assert.deepEqual(claimed.intents, { [claim.intent.key]: claim.intent });

  finishPoll();
  assert.equal((await stalePoll).status, 'stale');
  assert.deepEqual(store.saved(), claimed);
  const next = await scanConsumer(store, store.read(), view(cancellation, 'c'.repeat(40)), minute(17));
  assert.deepEqual(next.notifications.map(notice => notice.change), [['bucha', 'active', 'normal']]);
  assert.deepEqual(store.saved().intents, claimed.intents);
});

test('competing snapshot-only scans fence each other even at the same publication generation', async () => {
  const { store, active } = await beforeClaim();
  const held = store.read();
  const latest = snapshotOnly(active, 'b');
  const expired = await scanConsumer(store, held, latest, minute(16));
  assert.equal(expired.status, 'current');
  assert.equal(expired.expired.length, 1);
  const winner = store.saved();
  assert.equal(winner.state.consumerRevision, held.consumerRevision + 1);
  assert.equal(winner.state.cursor.generation, held.cursor.generation);
  assert.deepEqual(winner.state.pending, []);
  assert.deepEqual(winner.state.cursor.baselines, { bucha: 'normal' });

  const stale = await scanConsumer(store, held, latest, minute(16) - 1);
  assert.equal(stale.status, 'stale');
  assert.deepEqual(store.saved(), winner);
  const retry = await scanConsumer(store, store.read(), latest, minute(16));
  assert.equal(retry.consumerRevision, winner.state.consumerRevision + 1);
  assert.deepEqual(retry.expired, []);
  assert.deepEqual(retry.notifications, []);
  const latestState = store.saved();
  for (const consumerRevision of [undefined, -1, Number.MAX_SAFE_INTEGER]) {
    const invalid = await scanConsumer(store, { ...store.read(), consumerRevision }, latest, minute(16));
    assert.equal(invalid.status, 'invalid');
    assert.deepEqual(store.saved(), latestState);
  }
});

test('competing claims produce one intent and duplicate keys cannot change state', async () => {
  const { store, active, target } = await beforeClaim();
  const latest = snapshotOnly(active, 'b');
  const held = store.read();
  const claim = await claimDelivery(store, held, latest, minute(2), target);
  assert.equal(claim.status, 'claimed');
  const winner = store.saved();
  assert.equal((await claimDelivery(store, held, latest, minute(2), target)).status, 'stale');
  assert.equal((await claimDelivery(store, store.read(), latest, minute(2), target)).status, 'ineligible');
  assert.deepEqual(store.saved(), winner);

  const duplicate = consumerStore({ state: held, intents: winner.intents });
  const original = duplicate.saved();
  assert.equal((await claimDelivery(duplicate, duplicate.read(), latest, minute(2), target)).status, 'duplicate');
  assert.deepEqual(duplicate.saved(), original);
});

test('a competing claim for another district can succeed after reloading', async () => {
  const { store, active } = await beforeClaim();
  const region = row(120);
  region.json.attention.text = 'В області діють екстрені відключення.';
  region.json.meta.attentionHash = hash(region.json.attention.text);
  const regional = take(active, [region]);
  const latest = view(regional, 'c'.repeat(40));
  const held = store.read();
  const eventId = regional.events.at(-1).id;
  const first = await claimDelivery(store, held, latest, minute(2), { eventId, district: 'fastiv' });
  assert.equal(first.status, 'claimed');
  assert.equal(store.read().cursor.baselines.obukhiv, 'normal');
  const target = { eventId, district: 'obukhiv' };
  assert.equal((await claimDelivery(store, held, latest, minute(2), target)).status, 'stale');
  const second = await claimDelivery(store, store.read(), latest, minute(2), target);
  assert.equal(second.status, 'claimed');
  assert.deepEqual(store.saved().intents, { [first.intent.key]: first.intent, [second.intent.key]: second.intent });
});

test('restart after an ambiguous send or unacknowledged claim preserves the delivery fence', async () => {
  for (const acknowledged of [true, false]) {
    const { store, active, cancellation, target } = await beforeClaim();
    const latest = snapshotOnly(active, 'b');
    if (acknowledged) {
      // An ambiguous send leaves the committed intent without a confirmed outcome.
      assert.equal((await claimDelivery(store, store.read(), latest, minute(2), target)).status, 'claimed');
    } else {
      const lostAck = { commit(...args) {
        assert.equal(store.commit(...args), 'committed');
        throw new Error('Commit acknowledgement lost');
      } };
      await assert.rejects(claimDelivery(lostAck, store.read(), latest, minute(2), target), /acknowledgement lost/);
    }
    const saved = store.saved();
    const restarted = consumerStore(saved);
    assert.equal(Object.keys(saved.intents).length, 1);
    assert.deepEqual(saved.state.pending, []);
    assert.equal((await claimDelivery(restarted, restarted.read(), latest, minute(3), target)).status, 'ineligible');
    assert.deepEqual(restarted.saved(), saved);
    const next = await scanConsumer(restarted, restarted.read(), view(cancellation, 'c'.repeat(40)), minute(17));
    assert.deepEqual(next.notifications.map(notice => notice.change), [['bucha', 'active', 'normal']]);
    assert.deepEqual(restarted.saved().intents, saved.intents);
  }
});

test('phase 1.1 — da4404d round trip with a nonempty schedule and a district change',
  { skip: process.env.RELECTRIC_BASELINE_REPLAY !== '1' }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'relectric-baseline-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const input = execFileSync('git', ['archive', 'da4404df454aa25b061f580c2d3f09acefe51921', 'src', 'package.json', 'package-lock.json'],
      { maxBuffer: 8 * 1024 * 1024 });
    execFileSync('tar', ['-x', '-C', dir], { input });
    const old = await import(pathToFileURL(join(dir, 'src/state.js')));
    const legacy = await import(pathToFileURL(join(dir, 'src/checkpoint.js')));
    const saved = (state, writer, reader) => {
      const wire = writer.render(state);
      const next = JSON.parse(wire['checkpoint.json']);
      reader.validateCheckpoint(next);
      assert.deepEqual(render(next), wire);
      return next;
    };
    const initial = saved(old.advance(old.emptyState(stream), [row(1)], when + 1000).state, old, { validateCheckpoint });
    const post = { id: 42, source: 'dtek', text: 'Київщина: тривають екстрені відключення', publishedAt: when + 2000 };
    const active = saved(advance(initial, [], when + 2000, when + 2000, [post]).state, { render }, legacy);
    const rolled = old.advance(active, [row(3, false)], when + 3000).state;
    assert.equal(rolled.emergency.regional, undefined);
    assert.ok(rolled.regionalHistory);
    legacy.validateCheckpoint(rolled);
    const restored = saved(rolled, old, { validateCheckpoint });
    const next = advance(restored, [], when + 4000);
    assert.equal(next.changed, true);
    assert.deepEqual(next.state.emergency.regional, active.emergency.regional);
    assert.equal(next.state.lastDigest, rolled.lastDigest);
    assert.equal(next.state.schedule.hash, rolled.schedule.hash);
    validateCheckpoint(next.state);
    const edit = { ...post, editedAt: when + 5000, text: 'Київщина: екстрені відключення скасовано' };
    const after = advance(next.state, [], edit.editedAt, edit.editedAt, [edit]).state;
    assert.equal(after.emergency.regional.kind, 'cancelled');
    validateCheckpoint(after);
  });
