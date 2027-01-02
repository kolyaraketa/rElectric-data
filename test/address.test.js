import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { buildingLookup, selectBuilding } from '../scripts/observe-address.js';
import { compare, egress, warpTrace } from '../scripts/compare-address.js';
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
  assert.deepEqual(await selectBuilding(input), { ...body(repair), usedDirectory: false });
  const original = DisconSchedule.streets;
  DisconSchedule.streets = { ...original, unrelated: null };
  assert.deepEqual(await selectBuilding(input), { ...body(repair), usedDirectory: false });
  for (const directory of [true, 'bad', [], new Date(), { 'test city': null }, { 'test city': 'bad' },
    { 'test city': ['other', 1] }, { 'other city': [null] }]) {
    DisconSchedule.streets = directory;
    assert.deepEqual(await selectBuilding(input), { failure: 'invalid_response', failureStage: 'directory' });
  }
  for (const directory of [{ 'other city': ['other'] }, { 'test city': ['other'] }]) {
    DisconSchedule.streets = directory;
    assert.deepEqual(await selectBuilding(input), { failure: 'address_unresolved', failureStage: 'directory' });
  }
  DisconSchedule.streets = original;
  delete fixture.data.target;
  assert.deepEqual(await selectBuilding(input), { failure: 'address_unresolved', failureStage: 'record' });
  for (const patch of [{ result: undefined }, { showUserGroup: 'yes' }, { showCurOutageParam: null },
    { updateTimestamp: 'bad' }, { updateTimestamp: '19:00 31.02.2026' }, { data: [] }, { data: { other: null } }, { data: { other: [{}] } }]) {
    const saved = { ...fixture };
    Object.assign(fixture, patch);
    assert.deepEqual(await selectBuilding(input), { failure: 'invalid_response', failureStage: 'response' });
    Object.assign(fixture, saved);
  }
  fixture.result = false;
  assert.deepEqual(await selectBuilding(input), { failure: 'unavailable', failureStage: 'response' });
  fixture.result = true;
  fixture.data.target = repair;
  for (const [status, reason, result] of [
    [undefined, undefined, { failure: 'unknown' }],
    [403, 'error', { httpStatus: 403 }], [0, 'timeout', { failure: 'lookup_timeout' }],
    [0, 'error', { httpStatus: 0 }], [0, 'abort', { failure: 'unknown' }], [200, 'parsererror', { failure: 'invalid_response' }],
  ]) {
    window.jQuery.ajax = () => ({ done() { return this; }, fail(callback) { callback({ status }, reason); } });
    assert.deepEqual(await selectBuilding(input), { ...result, failureStage: reason === 'parsererror' ? 'response' : 'request' });
  }
  window.jQuery.ajax = () => ({ done() { return this; }, fail(callback) {
    callback({ status: 200, responseText: '<iframe src="/_Incapsula_Resource?PRIVATE">' }, 'parsererror');
  } });
  assert.deepEqual(await selectBuilding(input), { failure: 'access_challenge', failureStage: 'response' });
  window.jQuery.ajax = () => assert.fail('challenge must stop before form submission');
  for (const title of ['Access denied', 'Verify you are human', 'Request unsuccessful', 'Just a moment']) {
    document.title = title;
    assert.deepEqual(await selectBuilding(input), { failure: 'access_challenge', failureStage: 'readiness' });
  }
  document.title = '';
  document.querySelector = key => key.includes('_Incapsula_Resource') ? {} : null;
  assert.equal((await selectBuilding(input)).failure, 'access_challenge');
});

test('without a schedule form, verify the exact directory before selecting the December repair', async t => {
  const input = buildingLookup(['fixture', 'test street', 'target']);
  const directory = { result: true, streets: { fixture: ['test street'] } };
  const incident = { ...repair, start_date: '07:16 31.12.2026', end_date: '15:15 31.12.2026' };
  const answer = { result: true, showCurOutageParam: true, showUserGroup: false,
    showTableSchedule: false, showCurSchedule: false, showTablePlan: false, showTableFact: false,
    updateTimestamp: '07:17 31.12.2026', data: { unrelated: order, target: incident } };
  const meta = { 'meta[name="ajaxUrl"]': '/ua/ajax', 'meta[name="csrf-token"]': 'fixture' };
  let listing = directory;
  const calls = [];
  const globals = {
    location: { href: 'https://www.dtek-krem.com.ua/ua/shutdowns' },
    document: { title: '', querySelector: key => meta[key] ? { content: meta[key] } : null },
    window: { jQuery: { ajax({ url, type, data, timeout }) {
      calls.push(data);
      assert.equal(url, '/ua/ajax');
      assert.equal(type, 'POST');
      assert.ok(timeout > 0 && timeout <= 12_000);
      const response = data === 'method=getStreets' ? listing : answer;
      return { done(callback) { callback(response, null, { status: 200 }); return this; }, fail() {} };
    } } },
  };
  Object.assign(globalThis, globals);
  t.after(() => { for (const key in globals) delete globalThis[key]; });

  const at = Date.parse('2026-12-31T05:17:00Z');
  const selected = await selectBuilding(input);
  assert.deepEqual(calls, ['method=getStreets', input.data]);
  assert.deepEqual(selected, { ...body(incident), showUserGroup: false, updateTimestamp: answer.updateTimestamp, usedDirectory: true });
  const baseline = regional(empty);
  const activated = withAddress(baseline, advance(baseline, [], at), addressObservation(selected, at), at);
  assert.equal(activated.state.emergency.address.kind, 'local');

  for (const [reply, failure] of [
    [{ result: false, streets: directory.streets }, 'unavailable'],
    [{ streets: directory.streets }, 'invalid_response'], [{ result: true, streets: [] }, 'invalid_response'],
    [{ result: true, streets: { fixture: ['test street', null] } }, 'invalid_response'],
    [{ result: true, streets: { other: ['test street'] } }, 'address_unresolved'],
    [{ result: true, streets: { fixture: ['Test street'] } }, 'address_unresolved'],
  ]) {
    listing = reply;
    calls.length = 0;
    assert.deepEqual(await selectBuilding(input), { failure, failureStage: 'directory' });
    assert.deepEqual(calls, ['method=getStreets']);
  }
  for (const [key, value] of [['ajaxUrl', 'https://example.invalid/ua/ajax'], ['ajaxUrl', ''], ['csrf-token', ' ']]) {
    const tag = 'meta[name="' + key + '"]';
    const saved = meta[tag];
    meta[tag] = value;
    calls.length = 0;
    assert.deepEqual(await selectBuilding(input), { failure: 'invalid_response', failureStage: 'readiness' });
    assert.equal(calls.length, 0);
    meta[tag] = saved;
  }
  window.jQuery.ajax = ({ data }) => {
    calls.push(data);
    document.title = 'Access denied';
    return { done(callback) { callback(directory, null, { status: 200 }); return this; }, fail() {} };
  };
  assert.deepEqual(await selectBuilding(input), { failure: 'access_challenge', failureStage: 'readiness' });
  assert.deepEqual(calls, ['method=getStreets']);
  document.title = '';
  delete window.jQuery;
  assert.deepEqual(await selectBuilding(input), { failure: 'invalid_response', failureStage: 'readiness' });
});

test('group label visibility never substitutes for current outage visibility or applicable scope', () => {
  const hiddenLabel = record => ({ ...body(record, 5), showUserGroup: false });
  const activated = step(regional(empty), 5, addressObservation(hiddenLabel(order), time(5)));
  assert.equal(activated.emergency.address.kind, 'order');
  for (const patch of [{ result: false }, { showCurOutageParam: false }, { showCurOutageParam: undefined },
    { showUserGroup: undefined }, { showUserGroup: 'false' }, { selected: { ...empty, sub_type_reason: ['GPV1.2'] } },
    { selected: [order, repair] }, { selected: null }]) {
    assert.equal(addressObservation({ ...body(empty, 10), showUserGroup: false, ...patch }, time(10)), null);
  }
  const recovery = { ...body(empty, 10), showUserGroup: false };
  assert.equal(step(activated, 10, addressObservation(recovery, time(10))).emergency.address.kind, 'cancelled');
});

test('stabilization needs affirmative GPV scope even when the group label is hidden', () => {
  for (const showUserGroup of [true, false]) {
    for (const sub_type_reason of [null, []]) {
      const read = record => addressObservation({ ...body({ ...record, sub_type_reason }, 5), showUserGroup }, time(5));
      const unscoped = read(stabilization);
      for (const incident of [repair, order]) {
        assert.equal(read(incident), sample(incident, 5));
        const prior = regional(incident);
        const held = step(prior, 5, unscoped);
        assert.deepEqual(held.emergency.address, { ...prior.emergency.address, supported: false });
      }
      assert.equal(unscoped, null);
    }
    const scoped = addressObservation({ ...body(stabilization, 5), showUserGroup }, time(5));
    assert.equal(step(regional(repair), 5, scoped).emergency.address.kind, 'schedules');
    assert.equal(step(regional(order), 5, scoped).emergency.address.kind, 'cancelled');
  }
});

test('explicit normal and applicable emergency records cannot activate or replace an incident in either order', () => {
  const other = { ...empty, sub_type_reason: ['GPV1.2'] };
  for (const incident of [order, repair]) {
    for (const pair of [[empty, incident], [incident, empty]]) {
      const input = sample(pair, 5);
      assert.equal(input, null);
      for (const record of [empty, order, repair]) {
        const previous = regional(record);
        const held = step(previous, 5, input).emergency.address;
        assert.equal(held.kind, previous.emergency.address.kind);
        assert.equal(held.generation, previous.emergency.address.generation);
      }
    }
    for (const companion of [other, stabilization]) {
      assert.equal(sample([companion, incident]), sample(incident));
      assert.equal(sample([incident, companion]), sample(incident));
    }
  }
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
  const invalid = [{ result: false }, { showUserGroup: null }, { showCurOutageParam: false },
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
  const rejected = sample({ ...stabilization, sub_type_reason: [] }, 5);
  const combined = withAddress(prior, ordinary, rejected, time(5));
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

test('neutral and Cloudflare trace checks return only allowlisted egress fields', () => {
  const ip = '192.0.2.1';
  const expected = { ip, country: 'UA', asn: 64500 };
  assert.deepEqual(egress({ ip, country_code: 'UA', connection: { asn: 64500 }, city: 'private' }), expected);
  assert.deepEqual(egress({ ip, country: 'UA', org: 'AS64500 private' }), expected);
  for (const bad of [{ ip: 'private' }, { country: 'UA\nprivate' }, { asn: -1 }, { asn: null }]) {
    assert.equal(egress({ ip, country: 'UA', connection: { asn: 64500, ...bad }, ...bad }), null);
  }
  assert.deepEqual(warpTrace('ip=192.0.2.1\nwarp=on\nprivate=hidden'), { ip, warp: 'on' });
  assert.deepEqual(warpTrace('ip=::1\nwarp=off\n'), { ip: '::1', warp: 'off' });
  for (const text of ['ip=private\nwarp=on', 'ip=::1\nwarp=unknown', 'warp=on']) assert.equal(warpTrace(text), null);
});

test('only a verified WARP success repeats once with fresh direct controls and no proxy credentials', async () => {
  const server = 'socks5://127.0.0.1:40000';
  const check = (id, env) => {
    assert.deepEqual(env, id ? { DTEK_PROXY_SERVER: server } : {});
    return { ip: '192.0.2.' + (id + 1) };
  };
  for (const [status, order] of [['ok', [0, 1, 0, 0, 1, 0]], ['access_challenge', [0, 1, 0]],
    ['proxy_failure', [0, 1, 0]], ['stale', [0, 1, 0]], ['rate_limited', [0, 1]]]) {
    const seen = [], delays = [], checks = [];
    await compare((id, env) => { checks.push(id); return check(id, env); }, (id, env) => {
      check(id, env);
      seen.push(id);
      return id ? status : 'forbidden';
    }, server, ms => delays.push(ms));
    assert.deepEqual(seen, order);
    assert.deepEqual(checks, order);
    assert.equal(delays.length, status === 'ok' ? 1 : 0);
    if (delays.length) assert.ok(delays[0] > 299000 && delays[0] <= 300000);
  }
  await assert.rejects(compare(check, assert.fail, 'socks5://example.invalid:40000'), /Unexpected WARP/);
  assert.equal(await compare(() => undefined, assert.fail, server), false);
  assert.equal(await compare(() => ({ ip: '192.0.2.1' }), assert.fail, server), false);
});

test('only bounded read-only jobs install Playwright and launch sandboxed Chrome', () => {
  const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
  const yaml = read('../.github/workflows/prepare.yml');
  const [setup, jobs] = yaml.split('\n  observe:\n');
  const [before, diagnostic] = setup.split('\n  diagnose:\n');
  assert.match(diagnostic, /github\.ref == 'refs\/heads\/experiment\/address-observer-proxy'/);
  assert.match(diagnostic, /github\.event_name == 'workflow_dispatch' && !inputs.publish && !inputs.bootstrap/);
  assert.match(before, /bright_data_free_check:[\s\S]+type: boolean\s+default: false/);
  assert.match(diagnostic, /!inputs.bright_data_free_check \|\| \(!inputs.accept_warp_terms && github.run_attempt == '1'\)/);
  const [setupBrowser, rest] = diagnostic.split('      - name: Diagnose one Ukrainian Browser API session');
  const [browser, warp] = rest.split('      - name: Set up consumer WARP');
  assert.match(browser, /if: inputs.bright_data_free_check/);
  assert.match(browser, /BRIGHT_DATA_CHECKS: \$\{\{ inputs.bright_data_checks \}\}/);
  assert.match(browser, /timeout-minutes: 56/);
  assert.match(browser, /secrets.BRIGHT_DATA_BROWSER_USERNAME[\s\S]+secrets.BRIGHT_DATA_BROWSER_PASSWORD/);
  assert.match(browser, /unset DTEK_PROXY_SERVER DTEK_PROXY_USERNAME DTEK_PROXY_PASSWORD/);
  assert.match(browser, /node scripts\/diagnose-address.js bright-data/);
  assert.doesNotMatch(before + setupBrowser + warp + jobs, /BRIGHT_DATA_/);
  assert.equal(warp.match(/!inputs\.bright_data_free_check/g).length, 3);
  assert.match(diagnostic, /persist-credentials: false/);
  assert.match(diagnostic, /timeout --kill-after=5s 165s bash scripts\/warp-client.sh setup/);
  assert.match(diagnostic, /WARP_TERMS_ACCEPTED: \$\{\{ inputs.accept_warp_terms \}\}/);
  assert.match(diagnostic, /if: always\(\)[\s\S]+run: bash scripts\/warp-client.sh cleanup/);
  assert.match(diagnostic, /unset DTEK_PROXY_USERNAME DTEK_PROXY_PASSWORD/);
  assert.match(diagnostic, /export DTEK_PROXY_SERVER=socks5:\/\/127\.0\.0\.1:40000/);
  const client = read('../scripts/warp-client.sh');
  assert.match(client, /if \[\[ "\$WARP_TERMS_ACCEPTED" == true \]\]; then set -- --accept-tos/);
  assert.match(client, /warp-cli "\$@" <\/dev\/null/);
  assert.ok(client.includes('warp mode proxy') && client.indexOf('warp mode proxy') < client.indexOf('warp connect'));
  assert.match(client, /signed-by=/);
  assert.match(client, /warp registration delete/);
  assert.match(diagnostic, /node scripts\/compare-address.js 3>&1 >\/dev\/null 2>&1/);
  assert.doesNotMatch(diagnostic, /contents: write|GITHUB_OUTPUT|src\/prepare|R2_|SCHEDULE_D1|TOKEN|secrets\.DTEK_PROXY/);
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
