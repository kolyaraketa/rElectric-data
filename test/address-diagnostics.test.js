import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { reportAddress } from '../src/address-diagnostics.js';
import { addressObservation, jobObservation, withAddress } from '../src/address.js';
import { observe } from '../scripts/observe-address.js';

const secret = 'PRIVATE_PLACEHOLDER\n::warning::https://example.invalid/?token=PRIVATE';
const now = Date.parse('2026-12-25T17:10:00Z');
const empty = { type: '', sub_type: '', start_date: '', end_date: '', sub_type_reason: ['GPV6.2'] };
const body = { result: true, showUserGroup: true, showCurOutageParam: true,
  updateTimestamp: '19:05 25.12.2026', selected: empty };

function logged(stage, diagnostic) {
  const lines = [];
  reportAddress(stage, diagnostic, (fd, line) => {
    assert.equal(fd, stage === 'observe' ? 3 : 1);
    lines.push(line);
  });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].split('\n').length, 2);
  assert.doesNotMatch(lines[0], /PRIVATE|\d/);
  return JSON.parse(lines[0]);
}

test('numeric secret masking cannot change public fields, values or JSON syntax', () => {
  const identifiers = ['0', '4', '03', '42', '429', '403', '143', '526'];
  const metrics = { startupMs: 403, navigationMs: 14326, lookupMs: 429, totalMs: 15526, ageMs: 942966 };
  for (const [stage, statuses] of [
    ['observe', ['ok', 'forbidden', 'rate_limited', 'server_error', 'other_http_error', 'lookup_timeout', 'invalid_response']],
    ['publish', ['stale', 'missing_transfer', 'invalid_transfer']],
  ]) {
    for (const status of statuses) {
      let line;
      reportAddress(stage, { status, ...metrics }, (_, output) => { line = output; });
      for (const identifier of identifiers) {
        const masked = line.replaceAll(identifier, '***');
        assert.equal(masked, line);
        assert.equal(JSON.parse(masked).status, status);
      }
    }
  }
});

test('duration and provider age buckets preserve slow operations and the expiry boundary', () => {
  for (const [ms, totalMs, ageMs, speed, providerAge] of [
    [0, 0, 0, 'fast', 'fresh'], [999, 4999, 299999, 'fast', 'fresh'],
    [1000, 5000, 300000, 'normal', 'aging'], [4999, 14999, 599999, 'normal', 'aging'],
    [5000, 15000, 600000, 'slow', 'near_expiry'], [9999, 29999, 899999, 'slow', 'near_expiry'],
    [10000, 30000, 900000, 'unusually_slow', 'stale'], [120000, 120000, 86400000, 'unusually_slow', 'stale'],
  ]) {
    assert.deepEqual(logged('observe', { status: 'ok', startupMs: ms, navigationMs: ms, lookupMs: ms, totalMs, ageMs }),
      { event: 'address', stage: 'observe', status: 'ok', startup: speed, navigation: speed, lookup: speed, total: speed, providerAge });
    assert.equal(logged('publish', { status: 'ok', ageMs }).providerAge, providerAge);
  }
});

test('diagnostics allow only known categories and bounded measurements', () => {
  const payload = { status: secret, startupMs: -1, navigationMs: NaN, lookupMs: 1.2, totalMs: Infinity,
    ageMs: now, [secret]: secret, url: secret, toJSON: () => secret };
  assert.deepEqual(logged('observe', payload), { event: 'address', stage: 'observe', status: 'unknown' });
  assert.deepEqual(logged('publish', { status: 'stale', ageMs: 900000, totalMs: 10 }),
    { event: 'address', stage: 'publish', status: 'stale', providerAge: 'stale' });
  for (const value of [secret, null, {}, '10', 10n, 120001]) {
    assert.equal(logged('observe', { status: 'ok', startupMs: value }).startup, undefined);
  }
  assert.doesNotThrow(() => reportAddress('publish', { status: 'ok' }, () => { throw Error(secret); }));
  assert.doesNotThrow(() => reportAddress('observe', { get status() { throw Error(secret); } }));
});

test('capture diagnostics separate invalid, hidden, unsupported and stale evidence', () => {
  for (const [patch, status] of [
    [{}, 'ok'], [{ result: false }, 'unavailable'], [{ showUserGroup: false }, 'unavailable'],
    [{ showCurOutageParam: secret }, 'invalid_response'], [{ selected: null }, 'invalid_response'],
    [{ updateTimestamp: secret }, 'invalid_response'], [{ updateTimestamp: '18:55 25.12.2026' }, 'stale'],
    [{ selected: { ...empty, sub_type_reason: ['GPV1.2'] } }, 'unsupported'],
    [{ selected: [empty, { ...empty, sub_type: secret, start_date: '19:00 25.12.2026' }] }, 'unsupported'],
  ]) {
    const diagnostic = {};
    const sample = addressObservation({ ...body, ...patch }, now, diagnostic);
    assert.equal(logged('observe', diagnostic).status, status);
    assert.equal(sample !== null, status === 'ok');
    if (status === 'ok') assert.equal(diagnostic.ageMs, 300000);
    if (status === 'stale') assert.equal(diagnostic.ageMs, 900000);
  }
});

test('publisher reports actual validation age without changing ordinary publication or recovery', () => {
  const wire = jobObservation(addressObservation(body, now));
  const active = { kind: 'local', generation: 2, updated: now - 360000, at: now - 350000, supported: true };
  const previous = { generation: 2, emergency: { address: active }, addressClock: true };
  for (const [input, time, status, age] of [
    [wire, now + 599999, 'ok', 899999], [wire, now + 600000, 'stale', 900000],
    ['', now, 'missing_transfer'], [undefined, now, 'missing_transfer'], [secret, now, 'invalid_transfer'],
    [wire, now - 1, 'invalid_transfer'], [wire, now, 'rejected', 300000],
  ]) {
    const watermark = status === 'rejected' ? now - 300000 : active.updated;
    const diagnostic = {};
    const prepared = { changed: true, state: { emergency: {}, generation: 3 } };
    const result = withAddress(previous, prepared, input, time, watermark, diagnostic);
    assert.deepEqual(result, withAddress(previous, prepared, input, time, watermark));
    assert.equal(result.changed, true);
    assert.equal(result.state.emergency.address.kind, status === 'ok' ? 'repaired' : 'local');
    assert.equal(logged('publish', diagnostic).status, status);
    assert.equal(diagnostic.ageMs, age);
  }
});

test('a fresh input deferred by the clock guard cannot change the saved category', () => {
  const diagnostic = {};
  const active = { kind: 'local', generation: 2, updated: now - 360000, at: now - 350000, supported: true };
  const previous = { generation: 2, publishedAt: new Date(active.at).toISOString(),
    emergency: { address: active }, addressClock: true };
  const prepared = { changed: false, state: previous };
  const input = jobObservation(addressObservation(body, now));
  const result = withAddress(previous, prepared, input, now, null, diagnostic);
  assert.equal(logged('publish', diagnostic).status, 'deferred');
  assert.deepEqual(result.state.emergency.address, { ...active, supported: false });
});

test('mocked observation stages report only supported diagnoses and timing buckets', async t => {
  t.mock.method(Date, 'now', () => now);
  class TimeoutError extends Error {}
  for (const [scenario, status] of [
    ['success', 'ok'], ['launch', 'launch_failed'], ['timeout', 'navigation_timeout'],
    ['network', 'network_failure'], ['exception', 'unknown'], ['lookup', 'unknown'],
    ['cancel', 'unknown'], ['frame', 'unknown'], ['unavailableFrame', 'unknown'], ['generic', 'unknown'],
    ['missingFailure', 'unknown'], ['otherUrl', 'unknown'], ['unrelated', 'unknown'],
    ['stop', 'rate_limited'], [403, 'forbidden'], [503, 'server_error'], [401, 'other_http_error'],
    [{ httpStatus: 502 }, 'server_error'], [{ httpStatus: 0 }, 'unknown'], [{ failure: secret }, 'unknown'],
    [{ failure: 'lookup_timeout' }, 'lookup_timeout'],
  ]) {
    const handlers = {}, main = {};
    let url, closed = false;
    const navigationFailures = ['network', 'cancel', 'frame', 'unavailableFrame', 'generic', 'missingFailure', 'otherUrl', 'unrelated'];
    function failNavigation() {
      const code = scenario === 'cancel' ? 'net::ERR_ABORTED'
        : scenario === 'generic' ? 'net::ERR_FAILED' : 'net::ERR_CONNECTION_RESET';
      handlers.requestfailed({
        isNavigationRequest: () => scenario !== 'unrelated',
        url: () => url + (scenario === 'otherUrl' ? '?PRIVATE' : ''),
        frame() {
          if (scenario === 'unavailableFrame') throw Error(secret);
          return scenario === 'frame' ? {} : main;
        },
        failure: () => scenario === 'missingFailure' ? null : { errorText: code },
      });
    }
    const page = {
      mainFrame: () => main,
      on(name, fn) { handlers[name] = fn; },
      url: () => url,
      async close() {},
      async goto(target) {
        url = target;
        if (scenario === 'timeout') throw new TimeoutError(secret);
        if (navigationFailures.includes(scenario)) failNavigation();
        if (navigationFailures.includes(scenario) || scenario === 'exception') throw Error(secret);
        return { status: () => typeof scenario === 'number' ? scenario : 200 };
      },
      async evaluate() {
        if (scenario === 'stop') handlers.response({ status: () => 429, url: () => url + '?token=PRIVATE' });
        if (scenario === 'stop' || scenario === 'lookup') throw Error(secret);
        return typeof scenario === 'object' ? scenario : body;
      },
    };
    const chromium = { async launch() {
      if (scenario === 'launch') throw Error(secret);
      return { newPage: async () => page, close: async () => { closed = true; } };
    } };
    const diagnostic = {};
    const run = observe([secret, secret, secret], { chromium, errors: { TimeoutError } }, diagnostic);
    if (scenario === 'launch') await assert.rejects(run);
    else assert.equal(await run, scenario === 'success' ? ['normal', now - 300000, now].join(',') : null);
    assert.equal(closed, scenario !== 'launch');
    const entry = logged('observe', diagnostic);
    assert.equal(entry.status, status);
    assert.ok(entry.startup);
    assert.equal(Boolean(entry.navigation), closed);
    if (scenario === 'success' || scenario === 'lookup') assert.ok(entry.lookup);
  }
});

test('only a uniquely attributable lookup transport failure is reported', async t => {
  const main = {}, handlers = {};
  const page = {
    mainFrame: () => main,
    on(name, callback) { handlers[name] = callback; },
    async goto(url) { this.url = () => url; return { status: () => 200 }; },
    evaluate: (select, input) => select(input),
  };
  const chromium = { launch: async () => ({ newPage: async () => page, close: async () => {} }) };
  const globals = {
    location: { href: 'https://www.dtek-krem.com.ua/ua/shutdowns' },
    document: { title: '', querySelector: () => null },
    DisconSchedule: { streets: { fixture: ['test & street'] } }, window: { jQuery: {} },
  };
  Object.assign(globalThis, globals);
  t.after(() => { for (const key in globals) delete globalThis[key]; });
  const cancel = 'net::ERR_ABORTED', reset = 'net::ERR_CONNECTION_RESET';
  for (const [name, events, expected] of [
    ['cancelled lookup', [['lookup', cancel]], 'unknown'],
    ['confirmed lookup reset', [['lookup', reset]], 'network_failure'],
    ['unrelated reset then lookup cancelled', [['other', reset, true], ['lookup', cancel]], 'unknown'],
    ['concurrent different forms', [['lookup', reset], ['other', cancel]], 'network_failure'],
    ['concurrent identical forms', [['lookup', reset], ['lookup', cancel]], 'unknown'],
    ['later identical reset', [['lookup', cancel], ['lookup', reset]], 'unknown'],
    ['second identical request still pending', [['lookup', reset], ['lookup', null]], 'unknown'],
    ['missing request body', [['missing', reset]], 'unknown'],
    ['unidentifiable concurrent request', [['missing', cancel], ['lookup', reset]], 'unknown'],
    ['unrelated frame', [['frame', reset]], 'unknown'],
    ['unrelated request alone', [['other', reset]], 'unknown'],
  ]) {
    let calls = 0;
    window.jQuery.ajax = ({ data }) => {
      calls++;
      const pending = [];
      for (const [kind, code, immediate] of events) {
        let failure = null;
        const request = {
          isNavigationRequest: () => false, method: () => 'POST', resourceType: () => 'xhr',
          url: () => new URL('/ua/ajax', page.url()).href, frame: () => kind === 'frame' ? {} : main,
          postData: () => kind === 'other' ? data.replace('PRIVATE', 'unrelated') : kind === 'missing' ? null : data,
          failure: () => failure,
        };
        handlers.request?.(request);
        if (!code) continue;
        const fail = () => { failure = { errorText: code }; handlers.requestfailed(request); };
        if (immediate) fail();
        else pending.push(fail);
      }
      for (const fail of pending) fail();
      return { done() { return this; }, fail(callback) { callback({ status: 0 }, 'error'); } };
    };
    const diagnostic = {};
    assert.equal(await observe(['fixture', 'test & street', 'PRIVATE'], { chromium }, diagnostic), null);
    assert.equal(calls, 1, name);
    assert.equal(logged('observe', diagnostic).status, expected, name);
  }
});

test('workflow exposes only the diagnostic descriptor and preserves failure exit status', () => {
  const yaml = readFileSync(new URL('../.github/workflows/prepare.yml', import.meta.url), 'utf8');
  const script = yaml.split('id: address\n')[1].split('run: |\n')[1].split('\n  publish:')[0];
  for (const status of [0, 1, 124]) {
    const stub = 'timeout() { echo PRIVATE; echo PRIVATE >&2; if [ "$STATUS" != 124 ]; then echo SAFE >&3; fi; return "$STATUS"; }';
    const result = spawnSync('bash', ['--noprofile', '--norc', '-ec', stub + '\n' + script],
      { env: { STATUS: String(status) }, encoding: 'utf8' });
    assert.equal(result.status, status === 0 ? 0 : 1);
    assert.equal(result.stderr, '');
    assert.doesNotMatch(result.stdout, /PRIVATE/);
    if (status === 124) {
      const line = result.stdout.split('\n')[0];
      assert.doesNotMatch(line, /\d/);
      assert.deepEqual(JSON.parse(line), { event: 'address', stage: 'observe', status: 'observation_timeout' });
    } else assert.match(result.stdout, /^SAFE\n/);
  }
});
