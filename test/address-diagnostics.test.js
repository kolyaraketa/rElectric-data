import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { reportAddress } from '../src/address-diagnostics.js';
import { addressObservation, jobObservation, withAddress } from '../src/address.js';
import { observe } from '../scripts/observe-address.js';
import { browserApi } from '../scripts/bright-data.js';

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
  const metrics = { deniedRequest: 'lookup', failureStage: 'request', startupMs: 403, navigationMs: 14326, lookupMs: 429, totalMs: 15526, ageMs: 942966 };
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
    ageMs: now, failureStage: secret, deniedRequest: secret, [secret]: secret, url: secret, toJSON: () => secret };
  assert.deepEqual(logged('observe', payload), { event: 'address', stage: 'observe', status: 'unknown' });
  assert.deepEqual(logged('publish', { status: 'stale', ageMs: 900000, totalMs: 10, failureStage: 'record', deniedRequest: 'resource' }),
    { event: 'address', stage: 'publish', status: 'stale', providerAge: 'stale' });
  for (const value of [secret, null, {}, '10', 10n, 120001]) {
    assert.equal(logged('observe', { status: 'ok', startupMs: value }).startup, undefined);
  }
  assert.doesNotThrow(() => reportAddress('publish', { status: 'ok' }, () => { throw Error(secret); }));
  assert.doesNotThrow(() => reportAddress('observe', { get status() { throw Error(secret); } }));
});

test('capture diagnostics separate invalid, hidden, unsupported and stale evidence', () => {
  for (const [patch, status] of [
    [{}, 'ok'], [{ result: false }, 'unavailable'], [{ showUserGroup: false }, 'ok'],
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

function xhr(page, data, id) {
  const request = {
    resourceType: () => 'xhr', isNavigationRequest: () => false, frame: () => page.mainFrame(),
    method: () => 'POST', url: () => new URL('/ua/ajax', page.url()).href, postData: () => data,
    headers: () => ({ 'x-request-id': id }), redirectedFrom: () => null, redirectedTo: () => null,
    failure: () => null, existingResponse: () => response,
  };
  const response = { request: () => request, status: () => 200, url: request.url, fromServiceWorker: () => false };
  return request;
}

function lookupFixture(t) {
  let elapsed;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(performance, 'now', () => elapsed);
  const streets = { fixture: ['test street'] };
  const meta = { 'meta[name="ajaxUrl"]': '/ua/ajax', 'meta[name="csrf-token"]': 'fixture' };
  const querySelector = key => meta[key] && { content: meta[key] };
  const globals = { location: {}, document: { querySelector },
    window: { jQuery: {} }, DisconSchedule: undefined };
  Object.assign(globalThis, globals);
  t.after(() => { for (const key in globals) delete globalThis[key]; });

  return async ({ fallback = false, stage = 'request', fault, lateDenial, duration = fallback ? 9001 : 1, env, connect, sleep } = {}) => {
    const handlers = {}, main = {}, diagnostic = {};
    const page = {
      mainFrame: () => main, on(name, fn) { handlers[name] = fn; },
      async goto(url) { location.href = url; return { status: () => 200 }; },
      url: () => location.href, evaluate: (select, input) => select(input),
      async close() { this.closed = true; },
    };
    elapsed = 0;
    globalThis.DisconSchedule = fallback ? undefined : { streets };
    document.title = '';
    document.querySelector = querySelector;
    function backgroundSuccess(data = 'method=getStreets') {
      const background = xhr(page, data);
      handlers.request(background);
      handlers.response(background.existingResponse());
    }
    let target;
    window.jQuery.ajax = ({ data, headers }) => {
      assert.equal(headers['Cache-Control'], connect ? 'no-cache, no-store' : undefined);
      const directory = data === 'method=getStreets';
      const problem = (directory ? 'directory' : 'request') === stage ? fault : undefined;
      const request = xhr(page, data, headers?.['X-Request-ID']);
      const response = request.existingResponse();
      if (problem === 'late duplicate') target = request;
      if (problem === 'other form' || problem === 'substituted') request.postData = () => 'method=other';
      if (problem === 'wrong id') request.headers = () => ({ 'x-request-id': 'unrelated' });
      if (problem === 'wrong frame') request.frame = () => ({});
      if (problem === 'unmarked') request.headers = () => ({});
      if (problem === 'redirect in') request.redirectedFrom = () => ({});
      if (problem === 'redirect out') request.redirectedTo = () => ({});
      if (problem === 'failed') request.failure = () => ({ errorText: secret });
      if (problem === 'no response') request.existingResponse = () => null;
      if (problem === 'lost metadata') request.existingResponse = () => { throw Error(secret); };
      if (problem === 'service worker') response.fromServiceWorker = () => true;
      if (problem === 'wrong owner') response.request = () => ({ ...request });
      if (problem === 'wrong endpoint') response.url = () => 'https://example.invalid/PRIVATE';
      if (problem === 'wrong status') response.status = () => 503;
      if (problem === 'background first') backgroundSuccess();
      if (problem !== 'no request') handlers.request(request);
      if (problem === 'during lookup') backgroundSuccess();
      if (problem === 'substituted' || problem === 'denied with background') backgroundSuccess(data);
      if (problem === 'denied with background') response.status = () => 403;
      if (problem === 'duplicate') handlers.request({ ...request });
      if (problem !== 'no response') handlers.response(response);
      if (problem === 'background') {
        const background = xhr(page, 'method=getStreets');
        handlers.request(background);
        handlers.response({ ...background.existingResponse(), status: () => 403 });
      }
      const payload = directory ? { result: true, streets } : { ...body, data: { target: empty } };
      return { done(callback) {
        elapsed = directory ? 9000 : duration;
        if (problem === 'title') document.title = 'Access denied';
        if (problem === 'iframe') document.querySelector = key => key.includes('_Incapsula_Resource') ? {} : querySelector(key);
        if (problem === 'page changed') location.href += '?PRIVATE';
        callback(payload, null, { status: 200 });
        return this;
      }, fail() {} };
    };
    const browser = { newPage: async () => page, async close() {
      await Promise.resolve();
      if (fault === 'proxy') handlers.requestfailed({ failure: () => ({ errorText: 'net::ERR_SOCKS_CONNECTION_FAILED' }) });
      if (lateDenial) handlers.response({ status: () => lateDenial, url: page.url,
        request: () => ({ isNavigationRequest: () => false, resourceType: () => 'image' }) });
      if (fault === 'during shutdown') backgroundSuccess();
      if (target) handlers.request({ ...target });
    } };
    const launches = [];
    const chromium = { async launch(options) { launches.push(options); return browser; },
      connectOverCDP: (url, options) => connect(browser, page, url, options) };
    const remote = connect && browserApi(env, diagnostic, sleep);
    const sample = await observe(['fixture', 'test street', 'target'], { chromium }, diagnostic, env, remote);
    return { sample, entry: logged('observe', diagnostic), closed: page.closed, launches };
  };
}

const server = 'http://private.invalid:8080';
const credentials = { DTEK_PROXY_USERNAME: 'PRIVATE_USER', DTEK_PROXY_PASSWORD: 'PRIVATE_PASSWORD' };
const managed = { BRIGHT_DATA_FREE_CHECK: 'true', BRIGHT_DATA_BROWSER_USERNAME: 'brd-customer-PRIVATE-zone-test',
  BRIGHT_DATA_BROWSER_PASSWORD: 'PRIVATE:@/?' };

test('Browser API filters page assets before the UA lookup and reports provisional bytes', async t => {
  const run = lookupFixture(t);
  const listeners = process.listenerCount('SIGTERM');
  for (const [scenario, status] of [['success', 'ok'], ['country', 'location_unverified'], ['missing', 'location_unverified'],
    ['denied with background', 'forbidden'], ['title', 'access_challenge'],
    ['wrong id', 'unknown'], ['meter', 'ok'], ['filter', 'resource_filter_failed']]) {
    const calls = [];
    let endpoint, options, context, patterns, paused, adFilter;
    const connect = (browser, page, url, settings) => {
      endpoint = url;
      options = settings;
      browser.version = () => '145.0.1.2';
      browser.newPage = async values => { context = values; return page; };
      const { goto, evaluate } = page, { close } = browser;
      page.goto = url => { calls.push(url); return goto(url); };
      page.isClosed = () => Boolean(page.closed);
      page.evaluate = async (...args) => {
        calls.push('lookup');
        const body = await evaluate(...args);
        if (body?.result) body.updateTimestamp = '19:06 25.12.2026';
        if (scenario === 'filter') await paused({ requestId: secret, resourceType: 'Image' });
        return body;
      };
      browser.close = () => { calls.push('close'); return close(); };
      page.context = () => ({ newCDPSession: async () => ({
        on(name, handler) { if (name === 'Fetch.requestPaused') paused = handler; },
        async send(name, params) {
          calls.push(name);
          if (name === 'Unblocker.enableAdBlock') adFilter = params;
          if (name === 'Fetch.enable') patterns = params.patterns;
          if (name === 'Captcha.setAutoSolve' || name === 'Fetch.failRequest') throw Error(secret);
          if (name === 'Proxy.getGeolocation') return { result: { country: scenario === 'country' ? 'us' : 'ua',
            ip_version: 4, asn: scenario === 'missing' ? {} : { asnum: 123 }, ip: secret, geo: secret } };
          if (name === 'Browser.getBandwidth') {
            if (scenario === 'meter') throw Error(secret);
            return { bandwidth: { total: 120, payload_bytes: 108, overhead_bytes: 12, before_session: 34,
              session_bytes: 70, client_hidden_bytes: 4, extra: secret,
              session_breakdown: { document: 10, script: 42, stylesheet: 8, image: 0, font: 0, media: 0, other: 10, url: secret },
              before_session_breakdown: { image: 34, [secret]: 99 } } };
          }
        },
      }) });
      return browser;
    };
    const { launches, entry, sample } = await run({ connect, env: managed, fault: scenario, fallback: true });
    assert.deepEqual(launches, []);
    assert.equal(endpoint, 'wss://brd.superproxy.io:9222');
    const basic = Buffer.from(managed.BRIGHT_DATA_BROWSER_USERNAME + '-country-ua:' + managed.BRIGHT_DATA_BROWSER_PASSWORD).toString('base64');
    assert.deepEqual(options, { headers: { Authorization: 'Basic ' + basic }, timeout: 30000 });
    assert.deepEqual(context, { locale: 'uk-UA', timezoneId: 'Europe/Kyiv', acceptDownloads: false });
    assert.equal(typeof paused, 'function');
    assert.deepEqual(adFilter, { version: '2', mode: 'full' });
    assert.deepEqual(patterns, ['Image', 'Font', 'Media', 'Stylesheet'].map(resourceType => ({ resourceType })));
    const expected = ['Unblocker.enableAdBlock', 'Fetch.enable', 'https://www.dtek-krem.com.ua/ua/shutdowns', 'Proxy.getGeolocation'];
    if (!['country', 'missing'].includes(scenario)) expected.push('lookup');
    if (scenario === 'filter') {
      expected.push('Fetch.failRequest');
      assert.equal(entry.failureStage, 'resource_filter');
    }
    assert.deepEqual(calls, [...expected, 'Browser.getBandwidth', 'close']);
    assert.equal(process.listenerCount('SIGTERM'), listeners);
    assert.equal(entry.status, status, scenario);
    assert.equal(sample, status === 'ok' ? ['normal', now - 240000, now].join(',') : null);
    assert.deepEqual(entry.browserApi, { version: '~B~E~F.~A.~B.~C',
      ...(scenario === 'missing' ? {} : { country: scenario === 'country' ? 'US' : 'UA', asn: '~B~C~D', ipVersion: '~E' }),
      ...(scenario === 'meter' ? {} : { provisionalBytes: '~B~C~A', payloadBytes: '~B~A~I', overheadBytes: '~B~C',
        warmupBytes: '~D~E', sessionBytes: '~H~A', clientHiddenBytes: '~E',
        sessionBreakdown: { document: '~B~A', script: '~E~C', stylesheet: '~I', image: '~A', font: '~A', media: '~A', other: '~B~A' },
        warmupBreakdown: { image: '~D~E' } }) });
  }
});

test('the resource filter never intercepts form, script or data requests by URL', async () => {
  const remote = browserApi(managed, {});
  const sent = [];
  let paused;
  const client = {
    on(event, handler) { if (event === 'Fetch.requestPaused') paused = handler; },
    async send(command, params) { sent.push([command, params]); },
  };
  await remote.connect({ connectOverCDP: async () => ({ version: () => '145.0.1.2', async close() {} }) });
  try {
    await remote.configure({ context: () => ({ newCDPSession: async () => client }) });
    for (const resourceType of ['Image', 'Font', 'Media', 'Document', 'Stylesheet', 'Script', 'XHR', 'Fetch', 'Other']) {
      const requestId = 'PRIVATE-' + resourceType;
      const block = ['Image', 'Font', 'Media', 'Stylesheet'].includes(resourceType);
      await paused({ requestId, resourceType, request: { url: block ? '/asset' : '/ua/ajax?name=image.png' } });
      assert.deepEqual(sent.at(-1), block ? ['Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }]
        : ['Fetch.continueRequest', { requestId }]);
    }
  } finally { await remote.close(); }
});

test('a reused UA page requires a new pair of owned POSTs and a fresh update every five minutes', async t => {
  const run = lookupFixture(t);
  const probe = t.mock.method(globalThis, 'fetch');
  for (const [fault, status] of [['none', 'ok'], ['old', 'not_fresh'], ['first old', 'not_fresh'], ['early', 'not_fresh'],
    ['location', 'location_unverified'], ['meter', 'meter_unavailable'], ['duplicate', 'post_ambiguous'], ['closed', 'session_ended'],
    ['probe', 'probe_failed'], ['missing', 'post_missing'], ['no response', 'response_unverified'],
    ['interrupted', 'lookup_interrupted'], ['no status', 'no_http_status'], ['shutdown meter', 'ok']]) {
    const ids = [], delays = [];
    probe.mock.mockImplementation(async (url, options) => {
      assert.equal(url, 'https://www.dtek-krem.com.ua/ua/shutdowns');
      assert.equal(options.method, 'HEAD');
      assert.equal(options.redirect, 'error');
      assert.equal(options.cache, 'no-store');
      assert.equal(options.mode, 'same-origin');
      return { status: fault === 'probe' ? 503 : 200 };
    });
    let requests = 0, navigations = 0, locations = 0, closed = 0, reads = 0, first, onClose;
    let clock = now - 240_000;
    Date.now.mock.mockImplementation(() => clock);
    const sleep = async (ms, _, { signal }) => {
      delays.push(ms);
      if (fault === 'closed') onClose();
      signal.throwIfAborted();
      clock += fault === 'early' ? ms - 100 : ms;
    };
    const connect = (browser, page) => {
      const { goto, on, evaluate } = page;
      page.goto = url => { navigations++; return goto(url); };
      page.once = (_, handler) => { onClose = handler; };
      page.off = () => { onClose = null; };
      page.isClosed = () => false;
      page.on = (name, handler) => on(name, name === 'request' ? request => {
        first ??= request;
        ids.push(request.headers()['x-request-id']);
        if (fault === 'no response' && ids.length === 4) request.existingResponse = () => null;
        if (fault !== 'missing' || ids.length !== 4) handler(request);
        if (fault === 'duplicate' && ids.length === 4) handler(first);
      } : handler);
      page.evaluate = async (...args) => {
        const result = await evaluate(...args);
        if (typeof args[1] === 'string') return result;
        if (++requests === 2 && fault !== 'old') result.updateTimestamp = '19:10 25.12.2026';
        if (requests === 2 && fault === 'interrupted') throw Error(secret);
        if (requests === 2 && fault === 'no status') return { httpStatus: 0, failureStage: 'request' };
        if (requests === 1 && fault === 'first old') result.updateTimestamp = '19:01 25.12.2026';
        return result;
      };
      browser.version = () => '158.0.0.0';
      browser.close = async () => { closed++; };
      page.context = () => ({ newCDPSession: async () => ({ on() {}, async send(command) {
        if (command === 'Proxy.getGeolocation') return { result: { asn: { asnum: 100 }, ip_version: 4,
          country: ++locations === 2 && fault === 'location' ? 'US' : 'UA' } };
        if (command === 'Browser.getBandwidth') {
          if (++reads === 2 && fault === 'meter' || reads === 4 && fault === 'shutdown meter') throw Error(secret);
          return { bandwidth: { total: 100 + reads } };
        }
      } }) });
      return browser;
    };
    const { sample, entry } = await run({ env: { ...managed, BRIGHT_DATA_CHECKS: '2' }, connect, fallback: true, sleep });
    assert.equal(entry.status, status, fault);
    assert.equal(closed, 1);
    assert.equal(navigations, 1);
    assert.equal(sample !== null, status === 'ok');
    assert.equal(new Set(ids).size, ids.length);
    if (fault === 'probe') {
      assert.equal(entry.failureStage, 'interval_probe');
      assert.equal(requests, 1);
    }
    if (fault === 'shutdown meter') {
      assert.equal(entry.browserApi.incomplete, true);
      continue;
    }
    if (fault === 'first old') {
      assert.equal(entry.browserApi.readings.length, 2);
      assert.equal(entry.providerAge, 'fresh');
    }
    if (status === 'ok') {
      assert.deepEqual(delays, [150000, 150000]);
      assert.equal(ids.length, 4);
      assert.equal(locations, 2);
      assert.equal(entry.providerAge, 'fresh');
      assert.deepEqual(entry.browserApi.readings, [
        { spanMs: '~A', ageMs: '~G~A~A~A~A', bytes: '~B~A~B' },
        { spanMs: '~D~A~A~A~A~A', ageMs: '~G~A~A~A~A', beforeBytes: '~B~A~C', bytes: '~B~A~D' },
      ]);
      assert.equal(entry.browserApi.provisionalBytes, '~B~A~E');
    }
  }
});

test('Browser API setup errors report the failed stage, close once and stop before navigation', async t => {
  const run = lookupFixture(t);
  const stages = ['browser_page', 'browser_version', 'cdp_session', 'ad_filter', 'resource_filter'];
  for (const failure of stages) {
    const calls = [];
    function step(stage, value) {
      calls.push(stage);
      if (stage === failure) throw Error(secret);
      return value;
    }
    const connect = (browser, page) => {
      browser.newPage = async () => step('browser_page', page);
      browser.version = () => step('browser_version', '145.0.1.2');
      page.context = () => ({ newCDPSession: async () => step('cdp_session', {
        on() {}, async send(command) {
          step(({ 'Unblocker.enableAdBlock': 'ad_filter', 'Fetch.enable': 'resource_filter' })[command] ?? command);
        },
      }) });
      page.goto = async () => step('navigation');
      browser.close = async () => step('close');
      return browser;
    };
    const { sample, launches, entry } = await run({ env: managed, connect });
    const expected = stages.slice(0, stages.indexOf(failure) + 1);
    if (['ad_filter', 'resource_filter'].includes(failure)) expected.push('Browser.getBandwidth');
    assert.deepEqual(calls, [...expected, 'close']);
    assert.deepEqual(launches, []);
    assert.equal(sample, null);
    assert.equal(entry.status, 'browser_setup_failed');
    assert.equal(entry.failureStage, failure);
  }
});

test('Browser API is opt-in, rejects mixed routes and never retries failed connections locally', async t => {
  const run = lookupFixture(t);
  assert.equal((await run({ env: managed })).launches.length, 1);
  let attempts = 0;
  const connect = () => { attempts++; throw Error(secret); };
  for (const patch of [{ BRIGHT_DATA_FREE_CHECK: undefined }, { BRIGHT_DATA_FREE_CHECK: 'false' }, { BRIGHT_DATA_BROWSER_PASSWORD: '' },
    { BRIGHT_DATA_BROWSER_USERNAME: managed.BRIGHT_DATA_BROWSER_USERNAME + '-country-us' }]) {
    await assert.rejects(run({ env: { ...managed, ...patch }, connect }), { message: 'Browser launch failed' });
  }
  assert.equal((await run({ env: { ...managed, DTEK_PROXY_SERVER: server }, connect })).entry.status, 'invalid_route');
  assert.equal(attempts, 0);
  await assert.rejects(run({ env: managed, connect }), { message: 'Browser launch failed' });
  assert.equal(attempts, 1);
  const readings = [{ spanMs: 0, ageMs: 1, bytes: 2, data: secret }, { ageMs: 1, bytes: secret }, null];
  assert.deepEqual(logged('observe', { browserApi: { readings } }).browserApi.readings,
    [{ spanMs: '~A', ageMs: '~B', bytes: '~C' }]);
  assert.deepEqual(logged('observe', { browserApi: { version: secret, country: secret, asn: secret,
    provisionalBytes: -1, ip: secret, session: secret, overheadBytes: NaN, warmupBytes: Infinity,
    clientHiddenBytes: secret, sessionBytes: '123', payloadBytes: 0.5, warmupBreakdown: { image: -1, other: 2 ** 53 },
    sessionBreakdown: { [secret]: 42, script: secret, document: null, other: {}, toJSON: () => secret } } }).browserApi, {});
});

test('one sandboxed launch routes the page and both owned requests with no proxy environment', async t => {
  const run = lookupFixture(t);
  for (const [env, options] of [
    [{ HTTP_PROXY: server, HTTPS_PROXY: server }, {}],
    [{ DTEK_PROXY_SERVER: '', DTEK_PROXY_USERNAME: '', DTEK_PROXY_PASSWORD: '' }, {}],
    [{ DTEK_PROXY_SERVER: server }, { proxy: { server } }],
    [{ DTEK_PROXY_SERVER: server, ...credentials }, { proxy: { server, username: 'PRIVATE_USER', password: 'PRIVATE_PASSWORD' } }],
    [{ DTEK_PROXY_SERVER: 'socks5://[::1]:1080' }, { proxy: { server: 'socks5://[::1]:1080' } }],
  ]) {
    const { sample, entry, launches } = await run({ fallback: true, env });
    assert.equal(sample, ['normal', now - 300000, now].join(','));
    assert.equal(entry.status, 'ok');
    assert.deepEqual(launches, [{
      channel: 'chrome', chromiumSandbox: true, headless: true, timeout: 15000,
      env: { HOME: process.env.HOME, PATH: process.env.PATH, LANG: 'C.UTF-8' }, ...options,
    }]);
  }
});

test('invalid proxy settings never reach Chrome or diagnostics', async t => {
  const run = lookupFixture(t);
  for (const [env, status] of [
    ...[' ', 'http://', 'http://host', 'http://host:0', 'http://host:65536', 'http://PRIVATE@host:80',
      server + '/PRIVATE', server + '?token=PRIVATE', server + '#PRIVATE', server + ',direct://',
      'socks5://host;direct:1080', 'socks5://999.888.1.2:1080', 'socks5://a..b:1080',
      'http://127.1:80', server + '\n'].map(value => [{ DTEK_PROXY_SERVER: value }, 'invalid_proxy']),
    [{ DTEK_PROXY_SERVER: 'socks4://host:1080' }, 'unsupported_proxy_protocol'],
    [{ DTEK_PROXY_SERVER: 'socks5://host:1080', ...credentials }, 'unsupported_proxy_auth'],
    [credentials, 'invalid_proxy_credentials'],
    [{ DTEK_PROXY_SERVER: server, DTEK_PROXY_USERNAME: 'PRIVATE' }, 'invalid_proxy_credentials'],
    [{ DTEK_PROXY_SERVER: server, DTEK_PROXY_PASSWORD: 'PRIVATE' }, 'invalid_proxy_credentials'],
    [{ DTEK_PROXY_SERVER: server, ...credentials, DTEK_PROXY_PASSWORD: secret }, 'invalid_proxy_credentials'],
  ]) {
    const { sample, entry, launches } = await run({ env });
    assert.deepEqual(launches, []);
    assert.equal(sample, null);
    assert.deepEqual(entry, { event: 'address', stage: 'observe', status });
  }
});

test('denials and proxy failures arriving during shutdown invalidate a pending recovery', async t => {
  const run = lookupFixture(t);
  const prior = { kind: 'local', generation: 1, at: now - 360000, updated: now - 360000, supported: true };
  for (const [lateDenial, status] of [[401, 'unauthorized'], [403, 'forbidden'], [429, 'rate_limited'], [null, 'proxy_failure']]) {
    const { sample, entry, closed } = await run(lateDenial ? { lateDenial }
      : { fault: 'proxy', env: { DTEK_PROXY_SERVER: 'socks5://proxy.invalid:1080' } });
    assert.equal(sample, null);
    assert.equal(entry.status, status);
    assert.equal(entry.deniedRequest, lateDenial ? 'resource' : undefined);
    assert.equal(entry.providerAge, undefined);
    assert.equal(closed, true);
    const state = { generation: 1, publishedAt: new Date(prior.at).toISOString(), emergency: { address: prior } };
    const result = withAddress(state, { state, changed: false }, jobObservation(sample), now);
    assert.deepEqual(result.state.emergency.address, { ...prior, supported: false });
  }
});

test('successful callbacks require one owned, direct request and response for every lookup step', async t => {
  const run = lookupFixture(t);
  const accepted = [];
  for (const [fallback, stage] of [[false, 'request'], [true, 'directory'], [true, 'request']]) {
    assert.equal((await run({ fallback })).sample, ['normal', now - 300000, now].join(','));
    for (const fault of ['no request', 'unmarked', 'wrong id', 'substituted', 'duplicate', 'other form', 'wrong frame', 'redirect in', 'redirect out',
      'failed', 'no response', 'wrong owner', 'wrong endpoint', 'wrong status', 'late duplicate', 'service worker', 'lost metadata']) {
      const { sample, entry } = await run({ fallback, stage, fault });
      if (sample !== null || entry.status !== 'unknown' || entry.failureStage !== stage) accepted.push([fallback, stage, fault]);
    }
  }
  assert.deepEqual(accepted, []);
});

test('a late challenge or page change rejects a successful building callback', async t => {
  const run = lookupFixture(t);
  for (const fallback of [false, true]) {
    for (const fault of ['iframe', 'title', 'page changed']) {
      const { sample, entry } = await run({ fallback, fault });
      assert.equal(sample, null, fault);
      assert.equal(entry.status, fault === 'page changed' ? 'unknown' : 'access_challenge');
      assert.equal(entry.failureStage, 'readiness');
    }
  }
});

for (const [stage, fault] of [
  ['directory', 'background first'], ['directory', 'during lookup'],
  ['request', 'during lookup'], ['request', 'during shutdown'],
]) {
  test('untagged getStreets leaves the owned request intact (' + stage + ', ' + fault + ')', async t => {
    const { sample, entry } = await lookupFixture(t)({ fallback: true, stage, fault });
    assert.equal(sample, ['normal', now - 300000, now].join(','));
    assert.equal(entry.status, 'ok');
  });
}

test('an identical untagged success cannot obscure a tagged denial', async t => {
  const run = lookupFixture(t);
  for (const stage of ['directory', 'request']) {
    const { sample, entry, closed } = await run({ fallback: true, stage, fault: 'denied with background' });
    assert.equal(sample, null);
    assert.equal(closed, true);
    assert.equal(entry.status, 'forbidden');
    assert.equal(entry.deniedRequest, 'lookup');
    assert.equal(entry.failureStage, stage);
  }
});

test('a background directory denial stops the inline lookup without claiming ownership', async t => {
  const { sample, entry, closed } = await lookupFixture(t)({ fault: 'background' });
  assert.equal(sample, null);
  assert.equal(closed, true);
  assert.equal(entry.status, 'forbidden');
  assert.equal(entry.deniedRequest, 'unknown');
  assert.equal(entry.failureStage, 'request');
});

test('directory and building callbacks share a strict twelve-second deadline', async t => {
  const run = lookupFixture(t);
  for (const fallback of [true, false]) {
    assert.ok((await run({ fallback, duration: 11999 })).sample);
    for (const duration of [12200, 12000]) {
      const { sample, entry } = await run({ fallback, duration });
      assert.equal(sample, null, String(duration));
      assert.equal(entry.status, 'lookup_timeout');
      assert.equal(entry.failureStage, 'request');
    }
  }
});

test('mocked observation stages report only supported diagnoses and timing buckets', async t => {
  t.mock.method(Date, 'now', () => now);
  class TimeoutError extends Error {}
  const proxy = { DTEK_PROXY_SERVER: server, ...credentials };
  for (const [scenario, status, env] of [
    ['success', 'ok'], ['launch', 'launch_failed'], ['timeout', 'navigation_timeout'],
    ['launch', 'launch_failed', proxy], ['shutdown', 'unknown', proxy], ['timeout', 'navigation_timeout', proxy],
    ['tunnel', 'proxy_failure', proxy], [407, 'proxy_failure', proxy], [403, 'forbidden', proxy],
    [{ ...body, selected: { ...empty, sub_type_reason: ['GPV1.2'] } }, 'unsupported', proxy],
    [{ ...body, updateTimestamp: '18:55 25.12.2026' }, 'stale', proxy],
    ['network', 'network_failure'], ['exception', 'unknown'], ['lookup', 'unknown'],
    ['cancel', 'unknown'], ['frame', 'unknown'], ['unavailableFrame', 'unknown'], ['generic', 'unknown'],
    ['missingFailure', 'unknown'], ['otherUrl', 'unknown'], ['unrelated', 'unknown'],
    ['stop', 'rate_limited'], [403, 'forbidden'], [503, 'server_error'], [401, 'unauthorized'],
    [{ httpStatus: 502 }, 'server_error'], [{ httpStatus: 0 }, 'unknown'], [{ failure: secret }, 'unknown'],
    [{ failure: 'lookup_timeout', failureStage: 'request' }, 'lookup_timeout'],
    [{ failure: 'invalid_response', failureStage: 'response' }, 'invalid_response'],
    [{ failure: 'access_challenge', failureStage: 'readiness' }, 'access_challenge'],
    [{ ...body, selected: null }, 'invalid_response'], [{ ...body, updateTimestamp: '18:55 25.12.2026' }, 'stale'],
  ]) {
    const handlers = {}, main = {};
    let url, closed = false, launches = 0;
    const navigationFailures = ['tunnel', 'network', 'cancel', 'frame', 'unavailableFrame', 'generic', 'missingFailure', 'otherUrl', 'unrelated'];
    function failNavigation() {
      const code = scenario === 'tunnel' ? 'net::ERR_TUNNEL_CONNECTION_FAILED' : scenario === 'cancel' ? 'net::ERR_ABORTED'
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
      async evaluate(_, { data, requestId }) {
        if (scenario === 'stop') handlers.response({ status: () => 429, url: () => url + '?token=PRIVATE' });
        if (scenario === 'stop' || scenario === 'lookup') throw Error(secret);
        const result = typeof scenario === 'object' ? scenario : body;
        if (!result.result) return result;
        const request = xhr(this, data, requestId);
        handlers.request(request);
        handlers.response(request.existingResponse());
        return { ...result, usedDirectory: false };
      },
    };
    const chromium = { async launch() {
      launches++;
      if (scenario === 'launch') throw Error(secret);
      return { newPage: async () => page, close: async () => {
        closed = true;
        if (scenario === 'shutdown') throw Error(secret);
      } };
    } };
    const diagnostic = {};
    const run = observe([secret, secret, secret], { chromium, errors: { TimeoutError } }, diagnostic, env);
    if (scenario === 'launch' || scenario === 'shutdown') await assert.rejects(run, { message: 'Browser ' + scenario + ' failed' });
    else assert.equal(await run, scenario === 'success' ? ['normal', now - 300000, now].join(',') : null);
    assert.equal(closed, scenario !== 'launch');
    assert.equal(launches, 1);
    const entry = logged('observe', diagnostic);
    assert.equal(entry.status, status);
    if (scenario === 'success') assert.equal(entry.failureStage, undefined);
    if (scenario === 403 || scenario === 401) assert.equal(entry.deniedRequest, 'document');
    if (scenario === 'stop') assert.equal(entry.deniedRequest, 'unknown');
    if (scenario?.failureStage) assert.equal(entry.failureStage, scenario.failureStage);
    if (scenario?.result) assert.equal(entry.failureStage, 'record');
    assert.ok(entry.startup);
    assert.equal(Boolean(entry.navigation), closed);
    if (scenario === 'success' || scenario === 'lookup') assert.ok(entry.lookup);
  }
});

test('the first DTEK denial closes the page and identifies only a proven request', async () => {
  for (const [kind, code, origin, stage] of [
    ['document', 403, 'document', 'navigation'], ['style', 403, 'resource', 'navigation'],
    ['frame', 403, 'resource', 'navigation'], ['missing', 403, 'unknown', 'navigation'],
    ['lookup', 403, 'lookup', 'request'], ['directory', 403, 'lookup', 'directory'],
    ['duplicate', 403, 'unknown', 'request'], ['other', 403, 'resource', 'request'],
    ['unreadable', 403, 'unknown', 'readiness'],
    ['document', 401, 'document', 'navigation'], ['lookup', 429, 'lookup', 'request'],
  ]) {
    const handlers = {}, main = {};
    let closed = false;
    const page = {
      on(name, fn) { handlers[name] = fn; },
      mainFrame: () => main,
      async close() { closed = true; },
      async goto(url) {
        this.url = () => url;
        if (stage === 'navigation') deny({ isNavigationRequest: () => kind !== 'style',
          frame: () => kind === 'frame' ? {} : main, resourceType: () => 'document' });
        return { status: () => 200 };
      },
      async evaluate(_, { data, requestId, directoryId }) {
        const request = kind === 'directory' ? xhr(this, 'method=getStreets', directoryId) : xhr(this, data, requestId);
        if (kind === 'unreadable') request.postData = () => null;
        handlers.request(request);
        if (kind === 'duplicate') handlers.request({ ...request });
        if (kind === 'other') {
          const other = { ...request, postData: () => 'method=other' };
          handlers.request(other);
          deny(other);
        }
        try { deny(request); }
        finally {
          handlers.request({ ...request, postData: () => kind === 'directory' ? data : 'method=getStreets' });
        }
      },
    };
    function deny(request) {
      handlers.response({ status: () => code, url: () => request.url?.() ?? page.url() + '?PRIVATE',
        request() { if (kind === 'missing') throw Error(secret); return request; } });
      handlers.response({ status: () => 401, url: page.url });
      throw Error(secret);
    }
    const chromium = { launch: async () => ({ newPage: async () => page, close: async () => {} }) };
    const diagnostic = {};
    assert.equal(await observe([secret, secret, secret], { chromium, errors: {} }, diagnostic), null);
    const entry = logged('observe', diagnostic);
    assert.ok(closed, kind);
    assert.equal(entry.status, code === 403 ? 'forbidden' : code === 429 ? 'rate_limited' : 'unauthorized');
    assert.equal(entry.deniedRequest, origin, kind);
    assert.equal(entry.failureStage, stage, kind);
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
    window.jQuery.ajax = ({ data, headers }) => {
      calls++;
      const pending = [];
      for (const [kind, code, immediate] of events) {
        let failure = null;
        const request = xhr(page, data, headers['X-Request-ID']);
        if (kind === 'frame') request.frame = () => ({});
        if (kind === 'other') request.postData = () => data.replace('PRIVATE', 'unrelated');
        if (kind === 'missing') request.postData = () => null;
        request.failure = () => failure;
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

test('Browser API termination closes once even when metering stalls', async () => {
  const prior = process.listeners('SIGTERM');
  const remote = browserApi(managed, {});
  const calls = [];
  const browser = { version: () => '145.0.1.2', close: async () => { calls.push('close'); } };
  await remote.connect({ connectOverCDP: async () => browser });
  const client = { on() {}, async send(name) {
    calls.push(name);
    if (name === 'Browser.getBandwidth') return new Promise(() => {});
  } };
  await remote.configure({ context: () => ({ newCDPSession: async () => client }) });
  const terminate = process.listeners('SIGTERM').find(listener => !prior.includes(listener));
  terminate();
  assert.deepEqual(calls, ['Unblocker.enableAdBlock', 'Fetch.enable', 'Browser.getBandwidth']);
  const timeout = setTimeout(() => assert.fail('shutdown exceeded grace'), 4900);
  try {
    await remote.close();
    assert.deepEqual(calls, ['Unblocker.enableAdBlock', 'Fetch.enable', 'Browser.getBandwidth', 'close']);
    assert.deepEqual(process.listeners('SIGTERM'), prior);
  } finally { clearTimeout(timeout); }
});

test('local diagnostics isolate the transfer, hide browser output and enforce the route and deadline', () => {
  const cli = fileURLToPath(new URL('../scripts/diagnose-address.js', import.meta.url));
  const preload = `
    import { devNull } from 'node:os';
    import { writeSync } from 'node:fs';
    if (process.argv[1].endsWith('/observe-address.js')) {
      console.log('PRIVATE address');
      console.error('PRIVATE Cookie token');
      if (process.env.GITHUB_OUTPUT !== devNull) process.exit(1);
      const browserApi = process.argv[2] === 'bright-data' ? { provisionalBytes: '~B' } : undefined;
      writeSync(3, JSON.stringify({ event: 'address', stage: 'observe', status: 'ok', browserApi }) + '\\n');
      if (!process.env.HANG) process.exit(0);
      if (process.env.HANG === 'malformed') writeSync(3, 'PRIVATE\\n');
      process.on('SIGTERM', () => {});
      setInterval(() => {}, 1000);
      await new Promise(() => {});
    } else if (process.env.HANG) {
      const timer = setTimeout;
      globalThis.setTimeout = (run, ms) => timer(run, [50000, 70000, 390000].includes(ms) ? 750 : ms === 5000 ? 50 : ms);
    }
  `;
  for (const [route, env, status] of [
    ['direct', {}, 'ok'], ['proxy', { DTEK_PROXY_SERVER: server }, 'ok'],
    ['proxy', {}, 'invalid_route'], ['direct', { DTEK_PROXY_SERVER: server }, 'invalid_route'],
    ['bright-data', { DTEK_PROXY_SERVER: server }, 'invalid_route'],
    ['bright-data', { BRIGHT_DATA_CHECKS: '0' }, 'invalid_browser_api'],
    ['bright-data', { BRIGHT_DATA_CHECKS: '12' }, 'invalid_browser_api'],
    ['bright-data', { BRIGHT_DATA_CHECKS: '2', HANG: 'yes' }, 'observation_timeout'],
    ['bright-data', { HANG: 'malformed' }, 'observation_timeout'],
    ['proxy', { DTEK_PROXY_SERVER: server, HANG: 'yes' }, 'observation_timeout'],
  ]) {
    const result = spawnSync(process.execPath, [cli, route], {
      env: { ...env, GITHUB_OUTPUT: 'PRIVATE', NODE_OPTIONS: '--import=data:text/javascript,' + encodeURIComponent(preload) },
      encoding: 'utf8', timeout: 5000,
    });
    assert.equal(result.status, status === 'ok' ? 0 : 1, result.stderr || result.stdout);
    assert.equal(result.stderr, '');
    const metered = route === 'bright-data' && env.HANG === 'yes';
    assert.deepEqual(JSON.parse(result.stdout), { event: 'address', stage: 'observe', status,
      ...(metered ? { browserApi: { provisionalBytes: '~B' } } : {}) });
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
