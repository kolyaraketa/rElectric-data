import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { buildingLookup, selectBuilding } from '../scripts/observe-address.js';
import { addressObservation, jobObservation, withAddress } from '../src/address.js';
import { validateCheckpoint } from '../src/checkpoint.js';
import { hash } from '../src/schedule.js';
import { withScheduleImages } from '../src/schedule-images.js';
import { advance, emptyState, render } from '../src/state.js';

const minute = 60_000;
const start = Date.parse('2026-12-24T17:00:00Z');
const time = m => start + m * minute;
const stamp = m => '19:' + String(m).padStart(2, '0') + ' 24.12.2026';
const groups = ['GPV1.2', 'GPV6.2'];
const empty = { type: '', sub_type: '', sub_type_reason: groups, start_date: '', end_date: '', cek: null, voluntarily: null };
// Only the subtypes and time strings come from the public examples. Scope is synthetic.
const repair = { ...empty, type: 'test', sub_type: 'Аварійні ремонтні роботи',
  start_date: '16:53 24.12.2026', end_date: '20:53 24.12.2026' }; // 51627729386
const order = { ...empty, type: 'test', sub_type: 'Екстренні відключення (Аварійне без застосування графіку погодинних відключень)',
  start_date: '06:06 27.11.2026', end_date: '15:30 27.11.2026' }; // 45982836077
const stabilization = { ...empty, type: 'test', sub_type: 'Стабілізаційне відключення (Згідно графіку погодинних відключень)',
  start_date: '18:51 24.12.2026', end_date: '00:00 25.12.2026' }; // 51631093827
const body = (selected, m = 0) => ({ selected, result: true, showCurOutageParam: true, showUserGroup: true, updateTimestamp: stamp(m) });
const sample = (record, m = 0) => addressObservation(body(record, m), time(m));
const row = { revision: 'a'.repeat(40), blob: null, at: new Date(start).toISOString(), json: null };
function regional(record) {
  const state = emptyState();
  return withAddress(state, advance(state, [row], start), record && sample(record), start).state;
}

function step(state, m, input, watermark) {
  const result = withAddress(state, advance(state, [], time(m)), input, time(m), watermark);
  const saved = JSON.parse(render(result.state)['checkpoint.json']);
  validateCheckpoint(saved);
  if (!result.changed) assert.equal(result.state, state);
  return saved;
}

test('exact form selection discards unrelated records and aborts on a challenge or missing building', async t => {
  const values = ['test city', 'test street', 'target'];
  const input = buildingLookup(values);
  const fixture = { ...body(null), data: { unrelated: order, target: repair } };
  const globals = { location: { href: 'https://www.dtek-krem.com.ua/ua/shutdowns' },
    document: { title: '', querySelector: () => null }, DisconSchedule: { streets: { 'test city': ['test street'] } },
    window: { jQuery: { ajax(options) {
      assert.equal(options.url, '/ua/ajax');
      assert.equal(options.type, 'POST');
      const form = new URLSearchParams(options.data);
      assert.equal(form.get('method'), 'getHomeNum');
      assert.deepEqual(values.map((_, i) => form.get('data[' + i + '][value]')), values);
      return { done(callback) { callback(fixture, null, { status: 200 }); return this; }, fail() {} };
    } } } };
  Object.assign(globalThis, globals);
  t.after(() => { for (const key in globals) delete globalThis[key]; });
  assert.deepEqual(await selectBuilding(input), body(repair));
  const original = DisconSchedule.streets;
  for (const directory of [true, 'bad', [], new Date(), { 'test city': null }, { 'test city': 'bad' },
    { 'test city': ['other', 1] }, { 'other city': [null] }]) {
    DisconSchedule.streets = directory;
    assert.deepEqual(await selectBuilding(input), { failure: 'invalid_response' });
  }
  for (const directory of [{ 'other city': ['other'] }, { 'test city': ['other'] }]) {
    DisconSchedule.streets = directory;
    assert.deepEqual(await selectBuilding(input), { failure: 'address_unresolved' });
  }
  DisconSchedule.streets = original;
  delete fixture.data.target;
  assert.deepEqual(await selectBuilding(input), { failure: 'address_unresolved' });
  for (const patch of [{ result: undefined }, { showUserGroup: 'yes' }, { showCurOutageParam: null },
    { updateTimestamp: 'bad' }, { updateTimestamp: '19:00 31.02.2026' }, { data: [] }, { data: { other: null } }, { data: { other: [{}] } }]) {
    const saved = { ...fixture };
    Object.assign(fixture, patch);
    assert.deepEqual(await selectBuilding(input), { failure: 'invalid_response' });
    Object.assign(fixture, saved);
  }
  fixture.result = false;
  assert.deepEqual(await selectBuilding(input), { failure: 'unavailable' });
  fixture.result = true;
  fixture.data.target = repair;
  for (const [status, reason, result] of [
    [undefined, undefined, { failure: 'unknown' }],
    [403, 'error', { httpStatus: 403 }], [0, 'timeout', { failure: 'lookup_timeout' }],
    [0, 'error', { httpStatus: 0 }], [0, 'abort', { failure: 'unknown' }], [200, 'parsererror', { failure: 'invalid_response' }],
  ]) {
    window.jQuery.ajax = () => ({ done() { return this; }, fail(callback) { callback({ status }, reason); } });
    assert.deepEqual(await selectBuilding(input), result);
  }
  window.jQuery.ajax = () => assert.fail('challenge must stop before form submission');
  document.title = 'Access denied';
  assert.deepEqual(await selectBuilding(input), { failure: 'unknown' });
  document.title = 'Verify you are human';
  assert.deepEqual(await selectBuilding(input), { failure: 'access_challenge' });
});

test('classifies verified subtypes, spelling variants, empty records, and explicit line scopes', () => {
  for (const [record, kind] of [[order, 'order'], [repair, 'local'], [stabilization, 'stabilization'], [empty, 'normal']]) {
    for (const scope of [groups, ['GPV6.2'], groups.toReversed()]) {
      assert.equal(sample({ ...record, sub_type_reason: scope }), [kind, start, start].join(','));
    }
    assert.equal(sample({ ...record, sub_type_reason: ['GPV1.2'] }), null);
  }
  assert.equal(sample({ ...order, sub_type: '  ЕКСТРЕНІ   ВІДКЛЮЧЕННЯ. ', sub_type_reason: [] }), sample(order));
  assert.equal(sample({ ...repair, sub_type_reason: null }), sample(repair));
  assert.equal(sample([{ ...order, sub_type_reason: ['GPV1.2'] }, repair]), sample(repair));
  assert.equal(sample([repair, stabilization]), sample(repair));
  assert.equal(sample([repair, order]), null);
  assert.equal(addressObservation({ ...body(empty), updateTimestamp: '18:49 24.12.2026' }, time(2)),
    ['normal', start - 11 * minute, time(2)].join(','));
});

test('rejects incomplete, stale, hidden, unknown, other-line and planned evidence without clearing', () => {
  const active = regional(order);
  const invalid = [{ result: false }, { showUserGroup: false }, { showCurOutageParam: false },
    { updateTimestamp: '18:45 24.12.2026' }, { updateTimestamp: '19:06 24.12.2026' }, { updateTimestamp: '19:01 32.12.2026' }];
  for (const patch of invalid) assert.equal(addressObservation({ ...body(empty), ...patch }, time(5)), null);
  for (const record of [null, {}, [], [empty, null], { ...empty, sub_type: 'Планові ремонтні роботи' },
    { ...empty, sub_type: 'невідомо' }, { ...empty, type: 'other' }, { ...empty, end_date: '20:53 24.12.2026' },
    { ...empty, start_date: undefined }, { ...empty, sub_type_reason: undefined }, { ...empty, sub_type_reason: 'GPV6.2' },
    { ...empty, sub_type_reason: ['GPV9.9'] }, { ...stabilization, start_date: 'bad' }, { ...repair, sub_type_reason: ['GPV1.2'] }]) {
    assert.equal(sample(record, 5), null);
  }
  for (const input of [null, undefined, 'invalid', 'normal,0,0', sample(empty), sample(stabilization, 6)]) {
    const held = step(active, 5, input);
    assert.deepEqual(held.emergency.address, { ...active.emergency.address, supported: false });
    assert.equal(step(held, 10, sample(order, 10)).emergency.address.generation, active.generation);
  }
});

test('persists one transition per change through restarts, failure and recovery without touching district history', () => {
  const old = regional();
  validateCheckpoint(old);
  const baseline = regional(empty);
  const active = step(baseline, 5, sample(repair, 5));
  assert.equal(active.emergency.address.kind, 'local');
  assert.deepEqual(step(active, 8, addressObservation(body({ ...repair, end_date: '17:00 24.12.2026' }, 5), time(8))), active);
  const verified = withAddress(active, advance(active, [], time(10)), sample(repair, 10), time(10));
  assert.equal(verified.changed, false);
  assert.equal(verified.state, active);
  assert.equal(verified.clockUpdate, time(10));
  assert.equal(step(active, 11, sample(empty, 9), verified.clockUpdate).emergency.address.kind, 'local');
  const changed = step(active, 12, sample(order, 12), verified.clockUpdate);
  assert.equal(changed.emergency.address.kind, 'order');
  assert.equal(changed.generation, active.generation + 1);
  const held = step(changed, 14, sample(empty, 11));
  assert.equal(held.emergency.address.kind, 'order');
  assert.equal(step(held, 16, sample(empty, 16)).emergency.address.kind, 'cancelled');
  const clear = step(held, 16, sample(stabilization, 16));
  assert.equal(clear.emergency.address.kind, 'cancelled');
  assert.deepEqual(step(clear, 19, sample(empty, 19)), clear);
  const again = step(clear, 21, sample(repair, 21));
  assert.equal(step(again, 25, sample(stabilization, 25)).emergency.address.kind, 'schedules');
  const repaired = step(again, 42, sample(empty, 42));
  assert.equal(repaired.emergency.address.kind, 'repaired');
  assert.deepEqual(step(repaired, 48, sample(empty, 48)), repaired);
  const { address, ...district } = repaired.emergency;
  assert.deepEqual(district, old.emergency);
  for (const key of ['events', 'lastDigest', 'logicalAt', 'cursor', 'schedule']) assert.deepEqual(repaired[key], old[key]);
  const files = render(repaired);
  assert.deepEqual(JSON.parse(files['v1/snapshot.json']).emergency.address, address);
  assert.doesNotMatch(JSON.stringify(files), /sub_type|end_date|test street|target|Аварійні ремонтні роботи/u);
  for (const corrupt of [{ kind: 'arbitrary' }, { raw: 'value' }, { generation: 0 }, { at: time(50) }, { supported: 1 }]) {
    const copy = structuredClone(repaired);
    Object.assign(copy.emergency.address, corrupt);
    assert.throws(() => validateCheckpoint(copy), /Invalid publication/);
  }
});

test('clock-only observations preserve expiry and fold into the next required publication', () => {
  const active = regional(order);
  const legacy = structuredClone(active);
  delete legacy.addressClock;
  validateCheckpoint(legacy);
  const adopted = step(legacy, 5, sample(order, 5));
  assert.equal(adopted.addressClock, true);
  assert.equal(adopted.generation, legacy.generation + 1);
  assert.equal(adopted.emergency.address.generation, legacy.emergency.address.generation);
  const denied = step(active, 10, sample(empty, 8), time(8));
  assert.deepEqual(denied.emergency.address, { ...active.emergency.address, updated: time(8), supported: false });
  const restored = step(denied, 12, sample(order, 12));
  assert.deepEqual(restored.emergency.address, { ...active.emergency.address, updated: time(12) });
  assert.deepEqual(step(restored, 20, null, time(18)), restored);
  const heartbeat = step(restored, 72, null, time(55));
  assert.deepEqual(heartbeat.emergency.address, { ...active.emergency.address, updated: time(55) });
  assert.equal(heartbeat.generation, restored.generation + 1);
  assert.deepEqual(heartbeat.events, active.events);
  assert.throws(() => validateCheckpoint({ ...heartbeat, addressClock: 1 }), /Invalid publication/);
});

for (const kind of ['normal', 'order']) test('24 hours of advancing ' + kind + ' timestamps keep hourly public generations', () => {
  let state = regional(empty);
  const first = state.generation + Number(kind === 'order');
  let watermark = start, clocks = 0, publications = 0;
  for (let tick = 1; tick <= 288; tick++) {
    const now = time(5 * tick);
    const result = withAddress(state, advance(state, [], now), [kind, now, now].join(','), now, watermark);
    if (result.changed) {
      publications++;
      state = JSON.parse(render(result.state)['checkpoint.json']);
      validateCheckpoint(state);
      watermark = state.emergency.address.updated;
    } else {
      clocks++;
      assert.equal(result.state, state);
      watermark = result.clockUpdate;
    }
    assert.equal(watermark, now);
    assert.equal(state.emergency.address.generation, first);
    assert.equal(state.emergency.address.at, kind === 'order' ? time(5) : start);
  }
  assert.deepEqual({ clocks, publications, events: state.lastId }, { clocks: 264, publications: 24, events: 0 });
});

test('shares the publication generation and preserves a concurrent schedule and district change on lookup failure', async () => {
  const today = Date.parse('2026-12-23T22:00:00Z') / 1000;
  const at = new Date(time(5)).toISOString();
  const text = 'У Бучанському районі діють екстрені відключення.';
  const rows = [{ revision: 'b'.repeat(40), blob: 'c'.repeat(40), at, json: {
    regionId: 'kyiv-region', lastUpdated: at, lastUpdateStatus: { status: 'parsed', ok: true, code: 200, at },
    meta: { schemaVersion: '1.0.0', attentionHash: hash(text) }, attention: { text },
    fact: { today, update: '24.12.2026 19:00', data: { [today]: { 'GPV6.2': { 20: 'no' } } } },
  } }];
  const prior = regional(order);
  const ordinary = advance(prior, rows, time(5));
  const combined = withAddress(prior, ordinary, null, time(5));
  const { state } = await withScheduleImages(combined, time(5));
  validateCheckpoint(state);
  assert.equal(state.generation, prior.generation + 1);
  assert.equal(state.emergency.address.kind, 'order');
  assert.equal(state.emergency.address.supported, false);
  assert.equal(state.emergency.bucha.restricted, true);
  assert.deepEqual(state.events.map(event => event.type), ['schedule', 'emergency']);
  assert.deepEqual(state.events, ordinary.state.events);
  assert.deepEqual(state.schedule, ordinary.state.schedule);
  const changed = withAddress(state, advance(state, [], time(10)), sample(repair, 10), time(10));
  const next = await withScheduleImages(changed, time(10), { render: () => assert.fail('unexpected render') });
  validateCheckpoint(next.state);
  assert.equal(next.state.emergency.address.kind, 'local');
  assert.equal(next.pngs.size, 0);
  assert.deepEqual(next.state.images, state.images);
  assert.deepEqual(next.state.events, state.events);
});

test('only the bounded read-only job installs Playwright and launches sandboxed Chrome', () => {
  const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
  const yaml = read('../.github/workflows/prepare.yml');
  const [before, jobs] = yaml.split('\n  observe:\n');
  assert.ok(jobs);
  const [lookup, publish] = jobs.split('\n  publish:\n');
  assert.match(lookup, /continue-on-error: true/);
  assert.match(lookup, /github.event_name == 'workflow_dispatch' && inputs.publish/);
  assert.match(lookup, /test "\$GITHUB_REF" = "refs\/heads\/\$DEFAULT_BRANCH"/);
  const configured = "secrets.DTEK_CITY != '' && secrets.DTEK_STREET != '' && secrets.DTEK_BUILDING != ''";
  assert.ok(lookup.indexOf(configured) > lookup.indexOf('test "$GITHUB_REF"'));
  assert.ok(lookup.indexOf(configured) < lookup.indexOf('actions/checkout'));
  assert.match(lookup, /echo "configured=\$CONFIGURED" >> "\$GITHUB_OUTPUT"/);
  const guarded = lookup.slice(lookup.indexOf('      - uses: actions/checkout')).split('\n      - ');
  assert.equal(guarded.length, 4);
  for (const step of guarded) assert.match(step, /if: steps\.config\.outputs\.configured == 'true'/);
  assert.match(lookup, /permissions:\s+contents: read/);
  assert.match(lookup, /persist-credentials: false/);
  assert.match(lookup, /timeout-minutes: 3/);
  assert.match(lookup, /npm ci --ignore-scripts --include=dev/);
  assert.match(lookup, /timeout .*observe-address\.js 3>&1 >\/dev\/null 2>&1/);
  assert.match(lookup, /steps\.address\.outcome == 'success'/);
  assert.doesNotMatch(before + publish, /DTEK_(CITY|STREET|BUILDING)|observe-address\.js/);
  assert.doesNotMatch(lookup, /R2_|SCHEDULE_D1|TOKEN|contents: write/);
  assert.match(publish, /needs: observe/);
  assert.match(publish, /!cancelled\(\)/);
  assert.match(publish, /DTEK_OBSERVATION: .*needs\.observe\.result == 'success'.*needs\.observe\.outputs\.observation/);
  assert.match(publish, /npm ci --ignore-scripts --omit=dev/);
  const lock = JSON.parse(read('../package-lock.json')).packages;
  assert.equal(lock[''].dependencies['playwright-core'], undefined);
  assert.equal(lock['node_modules/playwright-core'].dev, true);
  assert.match(read('../scripts/observe-address.js'), /chromiumSandbox: true/);
  assert.doesNotMatch(read('../scripts/observe-address.js'), /--no-sandbox/);
});

for (const [name, initial, current, late] of [
  ['normal', empty, empty, repair], ['repaired', repair, empty, repair],
  ['cancelled', order, empty, order], ['schedules', repair, stabilization, repair],
  ['local', repair, repair, empty], ['order', order, order, stabilization],
]) {
  test('advancing ' + name + ' timestamps fence delayed contradictions without a public generation', () => {
    const first = regional(initial);
    const prior = initial === current ? first : step(first, 5, sample(current, 5));
    const refreshed = withAddress(prior, advance(prior, [], time(10)), sample(current, 10), time(10));
    assert.equal(refreshed.changed, false);
    const delayed = addressObservation(body(late, 7), time(15));
    const held = step(prior, 15, delayed, refreshed.clockUpdate);
    assert.equal(held.emergency.address.kind, name);
    assert.equal(held.emergency.address.generation, prior.emergency.address.generation);
    assert.equal(refreshed.clockUpdate, time(10));
    assert.equal(step(prior, 65, null, refreshed.clockUpdate).emergency.address.updated, time(10));
  });
}

for (const [kind, record] of [['repair', repair], ['extraordinary', order], ['stabilization', stabilization]]) {
  test('validates ' + kind + ' start against provider time even when reception is later', () => {
    const before = kind === 'stabilization' ? repair : empty;
    const state = regional(before);
    for (const start_date of [stamp(12), stamp(16), 'invalid', '', '03:30 25.10.2026', '03:30 29.03.2026', '19:00 31.11.2026']) {
      const input = addressObservation(body({ ...record, start_date }, 10), time(15));
      assert.equal(input, null, start_date);
      assert.equal(step(state, 15, input).emergency.address.kind, state.emergency.address.kind);
    }
    assert.ok(addressObservation(body({ ...record, start_date: stamp(10) }, 10), time(15)));
  });
}

test('transfers only the category and two exact clocks without decimal timestamp mask collisions', () => {
  const observed = time(9) + 12345;
  const input = addressObservation(body(repair, 5), observed);
  const wire = jobObservation(input);
  assert.match(wire, /^local,[A-J]{13},[A-J]{13}$/);
  const prior = regional(empty);
  const apply = value => withAddress(prior, advance(prior, [], time(10)), value, time(10)).state.emergency.address;
  assert.deepEqual(apply(wire), { kind: 'local', at: observed, updated: time(5), generation: 2, supported: true });
  for (const bad of [wire + '\n', wire.slice(0, -1) + '0', wire.replace('local', 'unknown'),
    jobObservation(['local', time(5) + 1, observed].join(',')), jobObservation(sample(repair, 11)),
    jobObservation(['local', time(-5), observed].join(','))]) assert.equal(apply(bad).kind, 'normal');
  for (const bad of [null, input + '\n', 'unknown,' + time(5) + ',' + observed, input + ',extra'])
    assert.equal(jobObservation(bad), null);
});

test('treats the observation job output as untrusted and rejects malformed or out-of-window transfers', () => {
  const active = regional(order);
  const now = time(10);
  for (const input of [undefined, 'normal,' + (now - 1) + ',' + now, 'other,' + now + ',' + now,
    sample(empty, 10) + '\nextra', sample(empty, 10) + ' '.repeat(8192), sample(empty, 11),
    ['normal', now, time(9)].join(','), ['normal', time(-5), now].join(',')]) {
    assert.equal(step(active, 10, input).emergency.address.kind, 'order');
  }
});
