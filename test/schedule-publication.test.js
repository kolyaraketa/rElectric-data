import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { crc32 } from 'node:zlib';
import { validateCheckpoint } from '../src/checkpoint.js';
import { DATA_REF, GUARD_REF, publish, readPublication } from '../src/git.js';
import { r2ImageUploader } from '../src/image-storage.js';
import { imageEntries, validSchedulePng, withScheduleImages } from '../src/schedule-images.js';
import { advance, emptyState, render } from '../src/state.js';

const plain = 'v1/images/GPV6.2.png';
const changes = 'v1/images/GPV6.2-changes.png';
const manifest = 'v1/images/GPV6.2.json';
const matrixManifest = 'v1/images/gpv-all.json';
const matrixPaths = ['today', 'today-changes', 'tomorrow', 'tomorrow-changes'].map(name => `v1/images/gpv-all-${name}.png`);
const originalDay = Date.parse('2026-12-03T22:00:00Z') / 1000;
const midnight = (originalDay + 86_400) * 1000;
const when = originalDay * 1000 + 3600_000;
const full = Object.fromEntries(Array.from({ length: 24 }, (_, i) => [i + 1, 'yes']));

function observation(id, ms, { day = originalDay, today = {}, tomorrow, other = {}, tomorrowOther, stable = {} } = {}) {
  const at = new Date(ms).toISOString();
  const localDay = day === originalDay ? '04' : '05';
  return { revision: id.repeat(40), blob: id.repeat(40), at, json: {
    regionId: 'kyiv-region', lastUpdated: at, lastUpdateStatus: { status: 'parsed', ok: true, code: 200, at },
    meta: { schemaVersion: '1.0.0' },
    fact: { today: day, update: `${localDay}.12.2026 00:00`, data: {
      [day]: { 'GPV6.2': { ...full, ...today }, 'GPV2.1': { ...full, ...stable },
        ...(other && { 'GPV1.1': { ...full, ...other } }) },
      ...((tomorrow || tomorrowOther) && { [day + 86_400]: {
        ...(tomorrow && { 'GPV6.2': { ...full, ...tomorrow } }),
        ...(tomorrowOther && { 'GPV1.1': { ...full, ...tomorrowOther } }),
      } }),
    } },
  } };
}

const prepare = (state, rows, at, options) => withScheduleImages(advance(state, rows, at), at, options);

test('reuses unchanged variants on a duplicate, heartbeat, and one group’s update', async () => {
  const first = observation('a', when);
  const initial = await prepare(emptyState(), [first], when);
  assert.equal(initial.pngs.size, 3);
  assert.equal(initial.state.images.plain.blob, initial.state.images.changes.blob);
  const noRender = { render: () => assert.fail('unchanged chart was rendered') };
  const duplicate = await prepare(initial.state, [first], when, noRender);
  assert.equal(duplicate.changed, false);
  assert.equal(duplicate.state, initial.state);
  const heartbeat = await prepare(initial.state, [], when + 3_600_000, noRender);
  assert.equal(heartbeat.changed, true);
  assert.equal(heartbeat.pngs.size, 0);
  const other = observation('b', when + 1000, { other: { 3: 'no' } });
  const revised = await prepare(initial.state, [other], when + 1000);
  assert.equal(revised.pngs.size, 2);
  assert.equal(revised.state.images.revision, other.revision);
  assert.equal(revised.state.images.plain.blob, initial.state.images.plain.blob);
  const before = new Map(imageEntries(initial.state.images));
  const after = new Map(imageEntries(revised.state.images));
  assert.deepEqual([...after.keys()], [plain, changes, ...matrixPaths]);
  for (const path of [plain, changes, ...matrixPaths.slice(2)]) assert.deepEqual(after.get(path), before.get(path));
});

test('regional-only changes reuse schedule images and leave the event chain unchanged', async () => {
  const initial = await prepare(emptyState(), [observation('a', when)], when);
  const now = when + 60_000;
  const post = { id: 1, source: 'dtek', publishedAt: now, text: 'Київщина: тривають екстрені відключення' };
  const noRender = { render: () => assert.fail('regional evidence caused a schedule render') };
  const next = await withScheduleImages(advance(initial.state, [], now, now, [post]), now, noRender);
  assert.equal(next.changed, true);
  assert.equal(next.pngs.size, 0);
  assert.equal(next.state.lastDigest, initial.state.lastDigest);
  assert.deepEqual(next.state.scheduleVerification, initial.state.scheduleVerification);
  assert.equal(next.state.emergency.regional.kind, 'order');
  assert.equal(advance(next.state, [], now, now, [post]).changed, false);
  const later = await prepare(next.state, [observation('b', now + 60_000, { today: { 3: 'no' } })], now + 60_000);
  assert.deepEqual(later.state.emergency.regional, next.state.emergency.regional);
  assert.notEqual(later.state.schedule.hash, next.state.schedule.hash);
  validateCheckpoint(later.state);
});

test('adds checksums to a legacy image generation without emitting schedule news', async () => {
  const initial = await prepare(emptyState(), [observation('a', when)], when);
  const legacy = structuredClone(initial.state);
  for (const [, image] of imageEntries(legacy.images)) {
    delete image.size;
    delete image.sha256;
  }
  validateCheckpoint(legacy);
  assert.equal(JSON.parse(render(legacy)[manifest]).plain.sha256, undefined);
  const upgraded = await prepare(legacy, [], when);
  assert.equal(upgraded.state.generation, legacy.generation + 1);
  assert.deepEqual(upgraded.state.events, legacy.events);
  for (const name of [manifest, matrixManifest]) {
    for (const ref of Object.values(JSON.parse(render(upgraded.state)[name])).filter(value => value?.blob)) {
      const bytes = upgraded.pngs.get(ref.blob);
      assert.equal(ref.size, bytes.length);
      assert.equal(ref.sha256, createHash('sha256').update(bytes).digest('hex'));
    }
  }
});

test('compares independently by group and date through withdrawal, catch-up, and midnight', async () => {
  const old = observation('a', when, { tomorrowOther: { 1: 'first' } });
  const first = observation('b', when + 1, { other: { 1: 'first' }, tomorrowOther: { 1: 'second' } });
  const elsewhere = observation('c', when + 2, {
    other: { 1: 'first' }, stable: { 2: 'no' }, tomorrowOther: { 1: 'second' },
  });
  const rolled = observation('d', midnight, { day: originalDay + 86_400, other: { 1: 'second' } });
  const withdrawn = observation('e', midnight + 1, { day: originalDay + 86_400, other: null });
  const restored = observation('f', midnight + 2, { day: originalDay + 86_400, other: {} });
  const { renderSchedulePng } = await import('../src/schedule-png.js');
  const charts = [];
  const record = { render: chart => { if (chart.group === null) charts.push(chart); return renderSchedulePng(chart); } };
  const next = await prepare(emptyState(), [old, first, elsewhere], when + 2, record);
  const highlighted = charts.find(chart => chart.title.includes('4 грудня') && chart.rows[2].changes.includes('added'));
  assert.deepEqual(highlighted.rows[0].changes.slice(0, 2), ['added', null]);
  const provenance = JSON.parse(render(next.state)[matrixManifest]);
  assert.deepEqual(provenance.comparisons['GPV1.1']['2026-12-04'], { revision: first.revision, previousRevision: old.revision });
  assert.deepEqual(provenance.comparisons['GPV2.1']['2026-12-04'], { revision: elsewhere.revision, previousRevision: old.revision });

  charts.length = 0;
  const rollover = await prepare(JSON.parse(JSON.stringify(next.state)), [rolled], midnight, record);
  const carried = charts.find(chart => chart.title.includes('5 грудня') && chart.rows[0].changes.includes('cancelled'));
  assert.deepEqual(carried.rows[0].changes.slice(0, 2), ['cancelled', 'added']);
  const unavailable = charts.find(chart => chart.title.includes('6 грудня'));
  assert.deepEqual(unavailable.rows, [{ label: null, slots: null, changes: [] }]);
  assert.deepEqual(rollover.state.images, (await prepare(emptyState(), [old, first, elsewhere, rolled], midnight)).state.images);
  const corrupted = structuredClone(rollover.state);
  corrupted.images.groupDays['GPV1.1']['2026-12-05'].prior.intervals = [];
  assert.throws(() => validateCheckpoint(corrupted), /Invalid publication checkpoint/);
  validateCheckpoint(rollover.state);

  charts.length = 0;
  const missing = await prepare(rollover.state, [withdrawn], midnight + 1, record);
  assert.deepEqual(charts[0].rows[0], { label: 'Група 1.1', slots: null, changes: [] });
  const returned = await prepare(missing.state, [restored], midnight + 2);
  const entries = new Map(imageEntries(returned.state.images));
  assert.deepEqual(entries.get(matrixPaths[0]), entries.get(matrixPaths[1]));
});

test('uses the immediately preceding accepted revision across catch-up and midnight rollover', async () => {
  const old = observation('a', when, { today: { 1: 'no' }, tomorrow: { 1: 'first' } });
  const intermediate = observation('b', midnight - 60_000, { tomorrow: { 1: 'first', 2: 'no' } });
  const rolled = observation('c', midnight, { day: originalDay + 86_400, today: { 1: 'second', 2: 'no' } });
  const initial = await prepare(emptyState(), [old], when);
  const silence = await prepare(initial.state, [], midnight, { render: () => assert.fail('clock-only rollover rendered') });
  assert.equal(silence.pngs.size, 0);
  assert.equal(silence.state.schedule.dates[0], '2026-12-04');
  const charts = [];
  const { renderSchedulePng } = await import('../src/schedule-png.js');
  const revised = await prepare(initial.state, [intermediate, rolled], midnight, {
    render: chart => { if (chart.group !== null) charts.push(chart); return renderSchedulePng(chart); },
  });
  assert.equal(revised.state.images.days['2026-12-05'].prior.revision, intermediate.revision);
  assert.equal(revised.state.images.revision, rolled.revision);
  const prepared = charts.find(chart => chart.rows[0].changes[0] === 'cancelled' && !chart.rows[0].changes[2]);
  assert.equal(prepared.rows.length, 1);
  assert.deepEqual(prepared.rows[0].changes.slice(0, 4), ['cancelled', 'added', null, null]);
  for (const bad of [{ revision: 'e'.repeat(40) }, { intervals: ['invalid', null] }]) {
    const damaged = structuredClone(revised.state);
    Object.assign(damaged.images.days['2026-12-05'].prior, bad);
    assert.throws(() => validateCheckpoint(damaged), /Invalid publication checkpoint/);
  }
  const wrongInput = structuredClone(revised.state);
  wrongInput.images.plain.key = 'e'.repeat(64);
  assert.throws(() => validateCheckpoint(wrongInput), /Invalid publication checkpoint/);
  const updated = await prepare(revised.state, [], midnight, { renderer: 'f'.repeat(64) });
  assert.equal(updated.changed, true);
  assert.equal(updated.state.generation, revised.state.generation + 1);
  assert.deepEqual(updated.state.events, revised.state.events);
  assert.equal(updated.state.images.changes.blob, revised.state.images.changes.blob);
});

test('retains each date’s highlights through another date’s change, polling, catch-up, and rollover', async () => {
  const old = observation('a', when, { tomorrow: {} });
  const first = observation('b', when + 1000, { today: { 1: 'first' }, tomorrow: { 2: 'first' } });
  const elsewhere = observation('c', when + 2000, { today: { 1: 'first' }, tomorrow: { 2: 'second' } });
  const rolled = observation('d', midnight, { day: originalDay + 86_400, today: { 2: 'second' } });
  const { renderSchedulePng } = await import('../src/schedule-png.js');
  const initial = await prepare(emptyState(), [old], when);
  const highlighted = await prepare(initial.state, [first], when + 1000);
  const unchanged = await prepare(highlighted.state, [], when + 3_600_000, {
    render: () => assert.fail('unchanged chart was rendered'),
  });
  assert.equal(unchanged.state.images.changes.blob, highlighted.state.images.changes.blob);
  const charts = [];
  const record = { render: model => { if (model.group !== null) charts.push(model); return renderSchedulePng(model); } };
  const next = await prepare(highlighted.state, [elsewhere], when + 2000, record);
  assert.deepEqual(charts.find(chart => chart.rows[0].changes[0] === 'added' && chart.rows[1].changes[2] === 'cancelled')
    .rows.map(row => row.changes.slice(0, 4)), [['added', null, null, null], [null, null, 'cancelled', 'added']]);
  charts.length = 0;
  const rollover = await prepare(initial.state, [first, elsewhere, rolled], midnight, record);
  assert.deepEqual(charts.find(chart => chart.rows[0].changes[2] === 'cancelled').rows[0].changes.slice(0, 4),
    [null, null, 'cancelled', 'added']);
  assert.deepEqual(JSON.parse(render(rollover.state)[manifest]).comparisons['2026-12-05'], {
    revision: elsewhere.revision, previousRevision: first.revision,
  });
  const split = await prepare(JSON.parse(JSON.stringify(next.state)), [rolled], midnight);
  assert.deepEqual(imageEntries(split.state.images).slice(0, 6), imageEntries(rollover.state.images).slice(0, 6));
});

test('carries the date baseline after its source revisions leave the retained event ring', async () => {
  const old = observation('a', when);
  const first = observation('b', when + 1, { today: { 1: 'first' }, stable: { 1: 'first' } });
  const highlighted = await prepare(emptyState(), [old, first], when + 1);
  const updates = Array.from({ length: 130 }, (_, i) => ({
    ...observation('c', when + 2 + i, { today: { 1: 'first' }, stable: { 1: 'first' }, other: { 3: i % 2 ? 'yes' : 'no' } }),
    revision: (i + 1).toString(16).padStart(40, '0'),
  }));
  const next = await prepare(highlighted.state, updates, when + 200);
  assert.equal(next.state.events.some(event => event.revision === first.revision), false);
  assert.deepEqual(next.state.images.days, highlighted.state.images.days);
  assert.deepEqual(next.state.images.groupDays['GPV2.1'], highlighted.state.images.groupDays['GPV2.1']);
  assert.equal(next.state.images.changes.blob, highlighted.state.images.changes.blob);
  validateCheckpoint(JSON.parse(JSON.stringify(next.state)));
});

test('prepares both scopes against each possible published predecessor, across midnight', async () => {
  const a = observation('a', when, { tomorrow: { 1: 'first', 2: 'second' }, tomorrowOther: { 1: 'first' } });
  const b = observation('b', midnight - 1, { tomorrow: { 1: 'second', 2: 'second' }, tomorrowOther: { 1: 'first' } });
  const c = observation('c', midnight, { day: originalDay + 86_400, today: { 1: 'no', 2: 'first' }, other: { 1: 'first' } });
  const initial = await prepare(emptyState(), [a], when);
  assert.equal(initial.state.images.plain.blob, initial.state.images.changes.blob);
  assert.equal(initial.state.images.tomorrow.blob, initial.state.images.tomorrowChanges.blob);
  const delivered = prior => ({ deliveryPlan: {
    basis: { main: [prior.source.revision, null], today: [prior.source.revision], tomorrow: [] }, history: [prior],
  } });
  const skipped = await prepare(initial.state, [b, c], midnight, delivered(initial.state.schedule));
  const intermediate = await prepare(initial.state, [b], midnight - 1);
  const updated = await prepare(intermediate.state, [c], midnight, delivered(intermediate.state.schedule));
  const { PNG } = await import('pngjs');
  const rgb = (pngs, ref, x, y) => {
    const { width, data } = PNG.sync.read(pngs.get(ref[0]));
    return data.subarray((y * width + x) * 4, (y * width + x) * 4 + 3).toString('hex');
  };
  assert.deepEqual(Object.keys(JSON.parse(render(skipped.state)[manifest]).delivery), [a.revision]);
  for (const [result, prior, added, unchanged] of [[skipped, a, 1, 0], [updated, b, 0, 1]]) {
    const files = render(result.state);
    const individual = JSON.parse(files[manifest]).delivery[prior.revision];
    const aggregate = JSON.parse(files[matrixManifest]).todayDelivery[prior.revision];
    const cellX = i => 215 + Math.floor(i * 22.5);
    assert.equal(rgb(result.pngs, individual, cellX(added), 233), 'ffdedc');
    assert.equal(rgb(result.pngs, aggregate, cellX(added), 842), 'ffdedc');
    assert.notEqual(rgb(result.pngs, individual, cellX(unchanged), 233), 'ffdedc');
    assert.notEqual(rgb(result.pngs, aggregate, cellX(unchanged), 842), 'ffdedc');
    assert.equal(rgb(result.pngs, individual, cellX(3), 233), 'd6f5dd');
    assert.equal(rgb(result.pngs, aggregate, cellX(3), 842), 'd6f5dd');
  }
  const restarted = JSON.parse(JSON.stringify(updated.state));
  validateCheckpoint(restarted);
  const heartbeat = await prepare(restarted, [], midnight + 3_600_000, {
    ...delivered(intermediate.state.schedule), render: () => assert.fail('unchanged delivery chart rendered'),
  });
  assert.deepEqual(heartbeat.state.images.delivery, restarted.images.delivery);
});

test('keeps a previous tomorrow row when a newer main photo omitted it', async () => {
  const a = observation('a', when, { today: { 1: 'first' }, tomorrow: { 1: 'first' } });
  const b = observation('b', when + 1, { today: { 1: 'second' } });
  const c = observation('c', when + 2, { today: { 1: 'second' }, tomorrow: { 1: 'second' } });
  const { renderSchedulePng } = await import('../src/schedule-png.js');
  const charts = new Map();
  const initial = advance(emptyState(), [a], when).state;
  const previous = advance(initial, [b], when + 1).state;
  const result = await prepare(previous, [c], when + 2, {
    deliveryPlan: { basis: { main: [b.revision, a.revision], today: [], tomorrow: [] }, history: [initial.schedule, previous.schedule] }, render: chart => {
    const bytes = renderSchedulePng(chart);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    charts.set(sha256, chart);
    return bytes;
  } });
  const files = render(result.state);
  assert.equal(Object.keys(JSON.parse(files[manifest]).delivery).length, 0);
  const variants = JSON.parse(files[`v1/images/delivery/main/${b.revision}.json`]);
  const chart = charts.get(variants[a.revision][1]);
  assert.deepEqual(chart.rows.map(row => row.changes.slice(0, 2)), [[null, null], ['cancelled', 'added']]);
  validateCheckpoint(result.state);
});

test('renders only the witnessed main basis from dense schedule history', async () => {
  const observations = Array.from({ length: 32 }, (_, i) => ({
    ...observation('b', when + i, { today: { 1: i % 2 ? 'no' : 'yes' }, tomorrow: { 1: 'first' } }),
    revision: String(i + 1).padStart(40, '0'),
  }));
  const result = advance(emptyState(), observations, when + 40);
  const prior = JSON.parse(result.state.payloads[result.state.events[0].payload]);
  const prepared = await withScheduleImages(result, when + 40, { deliveryPlan: {
    basis: { main: [prior.source.revision, prior.source.revision], today: [], tomorrow: [] },
    history: [prior],
  } });
  const group = JSON.parse(render(prepared.state)[manifest]);
  assert.deepEqual(Object.keys(group.delivery), [prior.source.revision]);
  assert.equal(prepared.state.images.deliveryHistory.length, 1);
  assert(imageEntries(prepared.state.images).length <= 7);
});

test('bounds a fully occupied two-date delivery plan to fifteen PNGs and small manifests', async t => {
  const observations = Array.from({ length: 11 }, (_, i) => observation(i.toString(16), when + i, {
    today: { [i + 1]: 'first' }, tomorrow: { [i + 1]: 'second' },
  }));
  const current = observation('f', when + 11, { today: { 17: 'no' }, tomorrow: { 20: 'no' } });
  const result = advance(emptyState(), [...observations, current], when + 11);
  const history = result.state.events.slice(0, 10).map(event => JSON.parse(result.state.payloads[event.payload]));
  const revisions = history.map(prior => prior.source.revision);
  const basis = { main: revisions.slice(0, 2), today: revisions.slice(2, 6), tomorrow: revisions.slice(6, 10) };
  const started = performance.now();
  const prepared = await withScheduleImages(result, when + 11, { deliveryPlan: { basis, history } });
  const files = render(prepared.state);
  const pngBytes = [...prepared.pngs.values()].reduce((bytes, png) => bytes + png.length, 0);
  assert.equal(prepared.pngs.size, 15);
  const mainBytes = Buffer.byteLength(files[manifest]);
  const aggregateBytes = Buffer.byteLength(files[matrixManifest]);
  const pairBytes = Buffer.byteLength(files[`v1/images/delivery/main/${revisions[0]}.json`]);
  assert(mainBytes <= 4096 && aggregateBytes <= 16 * 1024 && pairBytes <= 1024);
  t.diagnostic(`PNG bytes ${pngBytes}, manifest bytes ${mainBytes}/${aggregateBytes}/${pairBytes}, local preparation ${Math.round(performance.now() - started)} ms`);
  await assert.rejects(withScheduleImages(result, when + 11, { deliveryPlan: {
    basis: { ...basis, today: revisions.slice(2, 7) }, history,
  }, render: assert.fail }), /Invalid or oversized schedule delivery baseline plan/);
});

test('publishes a newer six-image guarded generation from the original variant checkpoint', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'prepared-delivery-rollback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  git('init', '-q', '--bare', 'remote.git');
  git('remote', 'add', 'origin', join(dir, 'remote.git'));

  const prior = await prepare(emptyState(), [observation('a', when)], when);
  const previous = prior.state.schedule;
  const base = publish(dir, '', prior.state, prior.pngs);
  const current = await prepare(prior.state, [observation('b', when + 1, { today: { 2: 'first' } })], when + 1, {
    deliveryPlan: { basis: { main: [previous.source.revision, null], today: [previous.source.revision], tomorrow: [] }, history: [previous] },
  });
  // Exercise the original writer's wire/checkpoint layout, including its image paths.
  const original = structuredClone(current.state);
  delete original.images.deliveryBasis;
  original.images.deliveryHistory = [{ source: { revision: previous.source.revision }, dates: previous.dates, any: previous.any,
    groups: Object.fromEntries(Object.entries(previous.groups).map(([group, { intervals, complete }]) => [group, { intervals, complete }])) }];
  const originalHead = publish(dir, base, original, current.pngs);
  const checkpoint = readPublication(dir);
  assert.equal(checkpoint.base, originalHead);
  assert(checkpoint.state.images.delivery.main[previous.source.revision]);
  const recovery = await prepare(checkpoint.state, [], Date.now(), { deliveryPlan: null });
  assert.equal(recovery.changed, true);
  assert.equal(recovery.state.generation, current.state.generation + 1);
  assert.equal(recovery.state.streamId, current.state.streamId);
  assert.equal(recovery.state.lastDigest, current.state.lastDigest);
  assert.equal(recovery.state.schedule.hash, current.state.schedule.hash);
  assert.equal(imageEntries(recovery.state.images).length, 6);
  const stored = new Set();
  const next = publish(dir, originalHead, recovery.state, recovery.pngs, key => stored.add(key));
  for (const ref of [DATA_REF, GUARD_REF]) assert.equal(git('--git-dir=remote.git', 'rev-parse', ref), next);
  const recovered = readPublication(dir);
  assert.equal(recovered.damagedImages.size, 0);
  assert(stored.size <= 6);
  assert(!Object.hasOwn(JSON.parse(render(recovered.state)[manifest]), 'delivery'));
  assert(!git('ls-tree', '-r', '--name-only', next).includes('v1/images/delivery/'));
});

test('refreshes unchanged upstream data when the confirmed receipt basis advances', async () => {
  const prior = observation('a', when);
  const next = observation('b', when + 1, { today: { 2: 'first' } });
  const current = observation('c', when + 2, { today: { 2: 'no' } });
  const first = advance(emptyState(), [prior], when).state.schedule;
  const second = advance(emptyState(), [next], when + 1).state.schedule;
  const choose = schedule => ({ deliveryPlan: {
    basis: { main: [schedule.source.revision, null], today: [schedule.source.revision], tomorrow: [] },
    history: [schedule],
  } });
  const before = await prepare(emptyState(), [prior, next, current], when + 2, choose(first));
  const after = await prepare(before.state, [], when + 3, choose(second));
  assert.equal(after.state.generation, before.state.generation + 1);
  assert.deepEqual(after.state.events, before.state.events);
  assert.equal(after.state.schedule.source.revision, current.revision);
  assert.deepEqual(Object.keys(after.state.images.delivery.main), [next.revision]);
  assert.notEqual(after.state.images.delivery.main[next.revision].image.blob, before.state.images.delivery.main[prior.revision].image.blob);
  validateCheckpoint(after.state);
});

test('bounds a full R2 upload attempt even when several calls succeed slowly', t => {
  const dir = mkdtempSync(join(tmpdir(), 'prepared-image-deadline-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bytes = readFileSync(new URL('fixtures/gpv-6-2-main.golden.png', import.meta.url));
  const signature = createHash('sha256').update(bytes).digest('hex');
  let now = 0;
  const timeouts = [];
  const uploader = r2ImageUploader({ R2_ACCOUNT_ID: 'a'.repeat(32), R2_IMAGE_BUCKET: 'valid-bucket',
    R2_IMAGE_ACCESS_KEY_ID: 'sample', R2_IMAGE_SECRET_ACCESS_KEY: 'sample' }, {
    now: () => now,
    run(command, args, options) {
      assert.equal(command, 'aws');
      assert.equal(options.env.SCHEDULE_D1_READ_TOKEN, undefined);
      assert.equal(options.killSignal, 'SIGKILL');
      timeouts.push(options.timeout);
      now += options.timeout;
      if (args.includes('get-object')) writeFileSync(args.at(-1), bytes);
      return { status: 0, stdout: JSON.stringify({ ContentLength: bytes.length, ContentType: 'image/png', Metadata: { sha256: signature } }) };
    },
  });
  const image = { size: bytes.length, sha256: signature };
  for (let i = 0; i < 3; i++) uploader('key-' + i, bytes, image, dir);
  assert.throws(() => uploader('key-3', bytes, image, dir), /Schedule R2 upload deadline exceeded/);
  assert.deepEqual(timeouts, [12_000, 12_000, 12_000, 12_000, 12_000, 12_000, 12_000, 6_000]);
  assert.throws(() => uploader('key-4', bytes, image, dir), /Schedule R2 upload deadline exceeded/);
  assert.equal(now, 90_000);
});

test('fully decodes PNGs and rejects corrupt image data inside complete chunks', () => {
  const bytes = Buffer.from(readFileSync(new URL('fixtures/gpv-6-2-main.golden.png', import.meta.url)));
  assert.equal(validSchedulePng(bytes), true);
  const duplicateHeader = Buffer.concat([bytes.subarray(0, 33), bytes.subarray(8, 33), bytes.subarray(33)]);
  assert.equal(validSchedulePng(duplicateHeader), false);
  const idat = bytes.indexOf('IDAT');
  assert.ok(idat > 8);
  const end = idat + 4 + bytes.readUInt32BE(idat - 4);
  bytes[idat + 4] ^= 255;
  bytes.writeUInt32BE(crc32(bytes.subarray(idat, end)), end);
  assert.equal(validSchedulePng(bytes), false);
});

test('checks the CRC of an ancillary PNG chunk skipped by the decoder', () => {
  const png = readFileSync(new URL('fixtures/gpv-6-2-main.golden.png', import.meta.url));
  const text = Buffer.from('tEXtComment\0Reviewed');
  const chunk = Buffer.alloc(text.length + 8);
  chunk.writeUInt32BE(text.length - 4);
  text.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(text), chunk.length - 4);
  const withComment = () => Buffer.concat([png.subarray(0, 33), chunk, png.subarray(33)]);
  assert.equal(validSchedulePng(withComment()), true);
  chunk[chunk.length - 1] ^= 1;
  assert.equal(validSchedulePng(withComment()), false);
});

test('credentialed publication checks the exact branch ref before checkout', () => {
  const workflow = readFileSync(new URL('../.github/workflows/prepare.yml', import.meta.url), 'utf8');
  const job = workflow.split('\n  publish:\n')[1];
  const condition = job.match(/^    if: >-\n((?:      [^\n]+\n)+)/m)?.[1].trim().replace(/\s+/g, ' ');
  assert.equal(condition, [
    "github.repository == 'kolyaraketa/rElectric-data'",
    "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)",
    "vars.ENABLE_DATA_PUBLICATION == 'true'",
    "github.event_name == 'workflow_dispatch'",
    "inputs.publish",
    "!cancelled()",
  ].join(' && '));

  const firstStep = job.match(/\n    steps:\n      - ([\s\S]*?)\n      - uses: actions\/checkout@/)?.[1];
  assert.match(firstStep, /^name: Validate the exact default-branch ref\n/);
  const [config, script] = firstStep.split('\n        run: |\n');
  assert.match(config, /PUBLICATION_REF: \$\{\{ github\.ref \}\}/);
  assert.match(config, /DEFAULT_BRANCH: \$\{\{ github\.event\.repository\.default_branch \}\}/);
  assert.doesNotMatch(script, /\$\{\{/);
  const validate = (ref, branch = 'main') => execFileSync('bash', ['--noprofile', '--norc', '-c', script], {
    env: { PUBLICATION_REF: ref, DEFAULT_BRANCH: branch }, stdio: 'pipe',
  });
  assert.doesNotThrow(() => validate('refs/heads/main'));
  assert.doesNotThrow(() => validate('refs/heads/Release', 'Release'));
  for (const ref of ['refs/tags/main', 'refs/heads/Main']) {
    assert.throws(() => validate(ref), { status: 1 });
  }
});

test('publication installs runtime dependencies only, including its PNG decoder', () => {
  const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
  const workflow = read('../.github/workflows/prepare.yml').split('\n  publish:\n')[1];
  assert.match(workflow, /run: npm ci .*--omit=dev/);
  const pkg = JSON.parse(read('../package.json'));
  const lock = JSON.parse(read('../package-lock.json'));
  assert.equal(pkg.dependencies.pngjs, '7.0.0');
  assert.equal(lock.packages[''].dependencies.pngjs, pkg.dependencies.pngjs);
  assert.equal(lock.packages['node_modules/pngjs'].dev, undefined);
});

test('fails closed with recovery guidance when the remote cannot supply a pinned PNG object', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'prepared-remote-blob-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  git('init', '-q', '--bare', 'remote.git');
  git('--git-dir=remote.git', 'config', 'receive.unpackLimit', '1000');
  const remote = pathToFileURL(join(dir, 'remote.git')).href;
  git('remote', 'add', 'origin', remote);
  const result = await prepare(emptyState(), [observation('a', when)], when);
  const base = publish(dir, '', result.state, result.pngs);
  const missing = result.state.images.plain.blob;
  const objectPath = join(dir, 'remote.git', 'objects', missing.slice(0, 2), missing.slice(2));
  const savedObject = readFileSync(objectPath);
  unlinkSync(objectPath);
  git('init', '-q', 'reader');
  git('-C', 'reader', 'remote', 'add', 'origin', remote);
  assert.throws(() => readPublication(join(dir, 'reader')), error => {
    assert.match(error.message, new RegExp(`Cannot fetch guarded publication ${base}`));
    assert.match(error.message, /clean checkout/);
    assert.match(error.message, /restore.*objects.*verified copy|GitHub Support/);
    assert.match(error.cause?.message ?? '', /git fetch failed/);
    assert.ok(error.cause.message.includes(missing));
    return true;
  });
  for (const ref of [DATA_REF, GUARD_REF]) {
    assert.equal(git('--git-dir=remote.git', 'rev-parse', ref), base);
  }
  writeFileSync(objectPath, savedObject, { flag: 'wx' });
  const recovered = readPublication(join(dir, 'reader'));
  assert.equal(recovered.base, base);
  assert.deepEqual(recovered.state, result.state);
  assert.equal(recovered.damagedImages.size, 0);
});

test('ships PNGs, manifest, and JSON in one guarded tree and retains it on a failed render', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'prepared-image-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  git('init', '-q', '--bare', 'remote.git');
  git('remote', 'add', 'origin', join(dir, 'remote.git'));
  // A legacy checkpoint still opens and can add images in its next generation.
  const first = observation('a', when);
  const legacy = advance(emptyState(), [first], when).state;
  const legacyResult = await prepare(legacy, [], when);
  assert.equal(legacyResult.state.generation, legacy.generation + 1);
  const initial = await prepare(emptyState(), [first], when);
  const { groupDays, today, todayChanges, tomorrow, tomorrowChanges, delivery, deliveryHistory, ...legacyImages } = initial.state.images;
  legacyImages.prior = null;
  delete legacyImages.days;
  delete legacyImages.previousRevision;
  publish(dir, '', { ...initial.state, images: legacyImages }, initial.pngs);
  const oldPublication = readPublication(dir);
  const start = await prepare(oldPublication.state, [], when);
  assert.equal(start.pngs.size, 2);
  assert.deepEqual(start.state.images.plain, legacyImages.plain);
  assert.deepEqual(start.state.images.changes, legacyImages.changes);
  const base = publish(dir, oldPublication.base, start.state, start.pngs);
  assert.deepEqual(start.state.events, oldPublication.state.events);
  const second = observation('b', when + 60_000, { today: { 1: 'first' } });
  const current = readPublication(dir);
  const incompletePng = Buffer.from('89504e470d0a1a0a0000000049454e44ae426082', 'hex');
  await assert.rejects(prepare(current.state, [second], when + 60_000, { render: () => incompletePng }),
    /did not return a PNG/);
  let calls = 0;
  const { renderSchedulePng } = await import('../src/schedule-png.js');
  await assert.rejects(prepare(current.state, [second], when + 60_000, { render: chart => {
    if (++calls === 2) throw new Error('renderer failed');
    return renderSchedulePng(chart);
  } }), /renderer failed/);
  assert.equal(calls, 2);
  assert.equal(readPublication(dir).base, base);
  assert.deepEqual(readPublication(dir).state, start.state);
  const candidate = await prepare(current.state, [second], when + 60_000);
  assert.throws(() => publish(dir, base, candidate.state), /missing.*png/i);
  assert.equal(readPublication(dir).base, base);
  const next = publish(dir, base, candidate.state, candidate.pngs);
  for (const ref of [DATA_REF, GUARD_REF]) {
    assert.equal(git('--git-dir=remote.git', 'rev-parse', ref).toString().trim(), next);
  }
  const paths = git('ls-tree', '--name-only', '-r', next, 'v1/images').toString().trim().split('\n');
  assert.deepEqual(paths, [changes, manifest, plain, matrixManifest, ...matrixPaths].sort());
  const provenance = JSON.parse(git('show', `${next}:${manifest}`));
  const snapshot = JSON.parse(git('show', `${next}:v1/snapshot.json`));
  assert.equal(provenance.revision, snapshot.schedule.source.revision);
  assert.equal(provenance.scheduleHash, snapshot.schedule.hash);
  assert.deepEqual(git('show', `${next}:${plain}`), candidate.pngs.get(provenance.plain.blob));
  assert.deepEqual(git('show', `${next}:${changes}`), candidate.pngs.get(provenance.changes.blob));
  assert.equal(render(candidate.state)[manifest], git('show', `${next}:${manifest}`).toString());
  const aggregate = JSON.parse(git('show', `${next}:${matrixManifest}`));
  assert.equal(aggregate.revision, snapshot.schedule.source.revision);
  assert.equal(aggregate.scheduleHash, snapshot.schedule.hash);
  for (const [path, { blob }] of imageEntries(candidate.state.images).slice(2)) {
    assert.equal(git('rev-parse', `${next}:${path}`).toString().trim(), blob);
    assert.ok(validSchedulePng(git('show', `${next}:${path}`)));
  }
  assert.deepEqual(readPublication(dir).state, candidate.state);
  const heartbeat = await prepare(candidate.state, [], when + 3_600_000 + 60_000);
  const latest = publish(dir, next, heartbeat.state, heartbeat.pngs);
  assert.equal(git('rev-parse', `${latest}:${changes}`).toString().trim(), provenance.changes.blob);

  git('--git-dir=remote.git', 'read-tree', latest);
  git('--git-dir=remote.git', 'update-index', '--cacheinfo', '100644', provenance.plain.blob, changes);
  const mixedTree = git('--git-dir=remote.git', 'write-tree').toString().trim();
  const mixedCommit = git('--git-dir=remote.git', '-c', 'user.name=Tester', '-c', 'user.email=tester@example.invalid',
    'commit-tree', mixedTree, '-m', 'Mismatched PNG').toString().trim();
  for (const ref of [DATA_REF, GUARD_REF]) git('--git-dir=remote.git', 'update-ref', ref, mixedCommit, latest);
  const damaged = readPublication(dir);
  assert.equal(damaged.base, mixedCommit);
  assert.deepEqual(damaged.state, heartbeat.state);
  assert.deepEqual(damaged.damagedImages, new Set([provenance.changes.blob]));
  const recoveryAt = when + 3_600_000 + 60_000;
  const repairOptions = { damagedImages: damaged.damagedImages };
  await assert.rejects(prepare(damaged.state, [], recoveryAt, {
    ...repairOptions, render: () => { throw new Error('repair renderer failed'); },
  }), /repair renderer failed/);
  assert.equal(readPublication(dir).base, mixedCommit);
  assert.throws(() => publish(dir, mixedCommit, { ...damaged.state, generation: damaged.state.generation + 1 }),
    /missing.*png/i);
  const repair = await prepare(damaged.state, [], recoveryAt, repairOptions);
  assert.equal(repair.changed, true);
  assert.equal(repair.pngs.size, 1);
  assert.equal(repair.state.generation, damaged.state.generation + 1);
  for (const key of ['cursor', 'events', 'payloads', 'lastDigest', 'emergency', 'streamId', 'schedule']) {
    assert.deepEqual(repair.state[key], damaged.state[key]);
  }
  const healed = publish(dir, mixedCommit, repair.state, repair.pngs);
  assert.equal(readPublication(dir).base, healed);
  assert.equal(readPublication(dir).damagedImages.size, 0);
  assert.equal(git('rev-parse', `${healed}:${changes}`).toString().trim(), provenance.changes.blob);

  git('--git-dir=remote.git', 'read-tree', healed);
  const missingMatrix = new Map(imageEntries(candidate.state.images)).get(matrixPaths[0]).blob;
  git('--git-dir=remote.git', '--work-tree=.', 'update-index', '--force-remove', matrixPaths[0]);
  const missingTree = git('--git-dir=remote.git', 'write-tree').toString().trim();
  const missingCommit = git('--git-dir=remote.git', '-c', 'user.name=Tester', '-c', 'user.email=tester@example.invalid',
    'commit-tree', missingTree, '-m', 'Missing PNG').toString().trim();
  for (const ref of [DATA_REF, GUARD_REF]) git('--git-dir=remote.git', 'update-ref', ref, missingCommit, healed);
  const missing = readPublication(dir);
  assert.deepEqual(missing.damagedImages, new Set([missingMatrix]));
  const filled = await prepare(missing.state, [], recoveryAt, { damagedImages: missing.damagedImages });
  const restored = publish(dir, missingCommit, filled.state, filled.pngs);
  assert.equal(readPublication(dir).damagedImages.size, 0);
  assert.equal(git('rev-parse', `${restored}:${matrixPaths[0]}`).toString().trim(), missingMatrix);

  git('--git-dir=remote.git', 'update-index', '--cacheinfo', '100644', provenance.plain.blob, 'v1/snapshot.json');
  const brokenJsonTree = git('--git-dir=remote.git', 'write-tree').toString().trim();
  const brokenJson = git('--git-dir=remote.git', '-c', 'user.name=Tester', '-c', 'user.email=tester@example.invalid',
    'commit-tree', brokenJsonTree, '-m', 'Mismatched JSON and missing PNG').toString().trim();
  for (const ref of [DATA_REF, GUARD_REF]) git('--git-dir=remote.git', 'update-ref', ref, brokenJson, restored);
  assert.throws(() => readPublication(dir), /tree disagrees with its checkpoint/i);
});

test('both guarded refs advance only after the complete verified R2 image set', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'prepared-r2-publish-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('init', '-q', '--bare', 'remote.git');
  git('remote', 'add', 'origin', pathToFileURL(join(dir, 'remote.git')).href);
  const old = await prepare(emptyState(), [observation('a', when)], when);
  const base = publish(dir, '', old.state, old.pngs);
  const state = { ...old.state, generation: old.state.generation + 1, publishedAt: new Date().toISOString() };
  const objects = new Map();
  const capture = (key, bytes, { size, sha256 }) => {
    assert.equal(readPublication(dir).base, base);
    assert.equal(bytes.length, size);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256);
    objects.set(key, { size, sha256 });
  };
  assert.throws(() => publish(dir, base, state, undefined, (...args) => {
    capture(...args);
    throw new Error('R2 readback failed');
  }), /R2 readback failed/);
  assert.equal(readPublication(dir).base, base);
  const abandoned = [...objects.keys()][0];
  objects.clear();
  const next = publish(dir, base, state, undefined, capture);
  assert.equal(readPublication(dir).base, next);
  assert.equal(git('--git-dir=remote.git', 'rev-parse', GUARD_REF), next);
  assert(!objects.has(abandoned));
  const files = render(readPublication(dir).state);
  const snapshot = JSON.parse(files['v1/snapshot.json']);
  for (const file of [manifest, 'v1/images/gpv-all.json']) {
    const images = Object.values(JSON.parse(files[file])).filter(entry => entry?.path);
    assert.equal(images.length, file === manifest ? 2 : 4);
    for (const { objectKey, size, sha256 } of images) {
      assert.equal(objectKey, `schedule/v1/${snapshot.imageSet}/${sha256}.png`);
      assert.deepEqual(objects.get(objectKey), { size, sha256 });
    }
  }
  assert.equal(snapshot.lastEventId, old.state.lastId);
});
