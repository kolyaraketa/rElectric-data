import { appendFileSync } from 'node:fs';
import { addressObservation, jobObservation } from '../src/address.js';
import { reportAddress } from '../src/address-diagnostics.js';

const url = 'https://www.dtek-krem.com.ua/ua/shutdowns';

const denials = [401, 403, 429];
const networkErrors = new Set(['net::ERR_NAME_NOT_RESOLVED', 'net::ERR_CONNECTION_RESET', 'net::ERR_CONNECTION_CLOSED',
  'net::ERR_CONNECTION_REFUSED', 'net::ERR_CONNECTION_TIMED_OUT', 'net::ERR_TIMED_OUT', 'net::ERR_INTERNET_DISCONNECTED',
  'net::ERR_ADDRESS_UNREACHABLE', 'net::ERR_NETWORK_CHANGED']);
const proxyErrors = new Set(['net::ERR_PROXY_CONNECTION_FAILED', 'net::ERR_TUNNEL_CONNECTION_FAILED',
  'net::ERR_SOCKS_CONNECTION_FAILED', 'net::ERR_SOCKS_CONNECTION_HOST_UNREACHABLE', 'net::ERR_NO_SUPPORTED_PROXIES',
  'net::ERR_PROXY_AUTH_REQUESTED', 'net::ERR_PROXY_AUTH_UNSUPPORTED', 'net::ERR_PROXY_AUTH_REQUESTED_WITH_NO_CONNECTION']);

function proxyOptions({ DTEK_PROXY_SERVER: server, DTEK_PROXY_USERNAME: username, DTEK_PROXY_PASSWORD: password }) {
  if (!server && !username && !password) return {};
  if (!server) return { error: 'invalid_proxy_credentials' };
  const url = URL.parse(server);
  if (!url?.hostname) return { error: 'invalid_proxy' };
  if (!['http:', 'socks5:'].includes(url.protocol)) return { error: 'unsupported_proxy_protocol' };
  // One endpoint only. Chrome also accepts proxy lists with an explicit direct fallback.
  const host = /^(?:http|socks5):\/\/([a-z\d.-]+|\[[a-f\d:.]+\]):[1-9]\d{0,4}\/?$/i.exec(server)?.[1];
  if (!host) return { error: 'invalid_proxy' };
  // SOCKS URLs use opaque hosts in Node. Check DNS labels and reject ambiguous numeric addresses.
  if (!host.startsWith('[') && (host.length > 253 || URL.parse('http://' + host)?.hostname !== host.toLowerCase()
    || host.split('.').some(label => !label || label.length > 63 || label.startsWith('-') || label.endsWith('-')))) {
    return { error: 'invalid_proxy' };
  }
  if (!username && !password) return { proxy: { server } };
  if (url.protocol === 'socks5:') return { error: 'unsupported_proxy_auth' };
  if ([username, password].some(value => !value?.trim() || /[\x00-\x1f\x7f]/.test(value))) {
    return { error: 'invalid_proxy_credentials' };
  }
  return { proxy: { server, username, password } };
}

export function buildingLookup([city, street, house]) {
  const form = new URLSearchParams({ method: 'getHomeNum' });
  for (const [i, [key, value]] of [['city', city], ['street', street], ['house_num', house], ['updateFact', '']].entries()) {
    form.set('data[' + i + '][name]', key);
    form.set('data[' + i + '][value]', value);
  }
  // A page-initiated XHR can have the identical form, especially for getStreets.
  return { city, street, house, data: form.toString(), directoryData: 'method=getStreets',
    requestId: crypto.randomUUID(), directoryId: crypto.randomUUID() };
}

// Run in the public form's own page. Do not return the street directory or other buildings.
export async function selectBuilding({ city, street, house, data, directoryData, requestId, directoryId, revalidate }) {
  const isMap = value => Object.prototype.toString.call(value) === '[object Object]';
  const text = value => typeof value === 'string' && value.trim() !== '';
  const deadline = performance.now() + 12_000;
  let directory = typeof DisconSchedule === 'undefined' ? undefined : DisconSchedule?.streets;
  const needsDirectory = directory === undefined;

  function readiness() {
    if (location.href !== 'https://www.dtek-krem.com.ua/ua/shutdowns') return 'unknown';
    if (document.querySelector('iframe[src*="/bframe"],#challenge-form,iframe[src*="_Incapsula_Resource"]')
      || /captcha|verify you are human|incident id|request unsuccessful|access denied|just a moment/i.test(document.title)) {
      return 'access_challenge';
    }
    if (document.baseURI && new URL('/ua/ajax', document.baseURI).origin !== location.origin) return 'invalid_response';
    if (typeof window.jQuery?.ajax !== 'function') return 'invalid_response';
    if (needsDirectory) {
      const endpoint = document.querySelector('meta[name="ajaxUrl"]')?.content;
      if (!['/ua/ajax', 'https://www.dtek-krem.com.ua/ua/ajax'].includes(endpoint)
        || !text(document.querySelector('meta[name="csrf-token"]')?.content)) return 'invalid_response';
    }
  }

  async function post(data, failureStage) {
    const failure = readiness();
    if (failure) return { failure, failureStage: 'readiness' };
    const timeout = Math.floor(deadline - performance.now());
    if (timeout <= 0) return { failure: 'lookup_timeout', failureStage };
    let oversized = false;
    const { body, status, reason, blocked } = await new Promise(resolve => window.jQuery.ajax({
      url: '/ua/ajax', type: 'POST', data, dataType: 'json', timeout, global: false,
      headers: { 'X-Request-ID': failureStage === 'directory' ? directoryId : requestId,
        ...(revalidate ? { 'Cache-Control': 'no-cache, no-store' } : {}) },
      xhrFields: { onprogress(event) {
        if (event.loaded > 1024 * 1024) {
          oversized = true;
          event.target.abort();
        }
      } },
    }).done((body, _, xhr) => resolve({ body, status: xhr.status }))
      .fail((xhr, reason) => resolve({ status: xhr?.status, reason,
        blocked: reason === 'parsererror' && /_Incapsula_Resource|challenge-form|verify you are human|request unsuccessful|access denied/i.test(xhr?.responseText) })));
    if (reason === 'timeout' || performance.now() >= deadline) return { failure: 'lookup_timeout', failureStage };
    if (oversized || reason === 'parsererror') {
      return { failure: blocked ? 'access_challenge' : 'invalid_response', failureStage: 'response' };
    }
    if (!Number.isInteger(status) || status === 0 && reason !== 'error') return { failure: 'unknown', failureStage };
    if (status !== 200) return { httpStatus: status, failureStage };
    return { body };
  }

  if (needsDirectory) {
    const result = await post(directoryData, 'directory');
    if (!Object.hasOwn(result, 'body')) return result;
    if (result.body?.result !== true) {
      return { failure: result.body?.result === false ? 'unavailable' : 'invalid_response', failureStage: 'directory' };
    }
    directory = result.body.streets;
  }
  const streets = isMap(directory) && Object.hasOwn(directory, city) && directory[city];
  if (!Array.isArray(streets) || !streets.includes(street) || !streets.every(text)) {
    const valid = isMap(directory) && Object.keys(directory).length && Object.entries(directory).every(([key, list]) =>
      text(key) && Array.isArray(list) && list.every(text));
    return { failure: valid ? 'address_unresolved' : 'invalid_response', failureStage: 'directory' };
  }

  const reply = await post(data, 'request');
  if (!Object.hasOwn(reply, 'body')) return reply;
  const failure = readiness();
  if (failure) return { failure, failureStage: 'readiness' };
  const { body } = reply;
  if (body?.result === false || body?.showCurOutageParam === false) return { failure: 'unavailable', failureStage: 'response' };
  if (!isMap(body?.data)) return { failure: 'invalid_response', failureStage: 'response' };
  const { result, showCurOutageParam, showUserGroup, updateTimestamp } = body;
  if (!Object.hasOwn(body.data, house)) {
    // Inspect unrelated records only on a miss. They cannot veto an exact match.
    const stamp = typeof updateTimestamp === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d (\d\d)\.(\d\d)\.(20\d\d)$/.exec(updateTimestamp);
    const date = stamp && [stamp[3], stamp[2], stamp[1]].join('-');
    const valid = isMap(body) && result === true && showCurOutageParam === true && typeof showUserGroup === 'boolean'
      && date && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().startsWith(date)
      && Object.entries(body.data).every(([key, value]) => {
        const records = Array.isArray(value) ? value : [value];
        return text(key) && records.length > 0 && records.length <= 2 && records.every(record => isMap(record)
          && ['type', 'sub_type', 'start_date', 'end_date'].every(field => typeof record[field] === 'string')
          && (record.sub_type_reason === null || Array.isArray(record.sub_type_reason)
            && record.sub_type_reason.length <= 2 && record.sub_type_reason.every(text)));
      });
    return valid ? { failure: 'address_unresolved', failureStage: 'record' }
      : { failure: 'invalid_response', failureStage: 'response' };
  }
  return { result, showCurOutageParam, showUserGroup, updateTimestamp, selected: body.data[house], usedDirectory: needsDirectory };
}

function httpFailure(status, proxy) {
  if (!Number.isInteger(status) || status < 100 || status > 599) return 'unknown';
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 407 && proxy) return 'proxy_failure';
  if (status === 429) return 'rate_limited';
  return status >= 500 ? 'server_error' : 'other_http_error';
}

async function timed(diagnostic, key, run) {
  const start = performance.now();
  try { return await run(); }
  finally { diagnostic[key] = Math.round(performance.now() - start); }
}

export function browserOptions(env) {
  const options = proxyOptions(env);
  if (options.error) return options;
  return {
    channel: 'chrome', chromiumSandbox: true, headless: true, timeout: 15_000,
    env: { HOME: process.env.HOME, PATH: process.env.PATH, LANG: 'C.UTF-8' },
    ...options,
  };
}

export async function observe(inputs, { chromium, errors }, diagnostic, env = {}, remote) {
  const options = browserOptions(env);
  if (options.error || remote && options.proxy) {
    diagnostic.status = options.error ?? 'invalid_route';
    return null;
  }
  let lookup = buildingLookup(inputs);
  diagnostic.status = 'launch_failed';
  const browser = await timed(diagnostic, 'startupMs', () => remote ? remote.connect(chromium) : chromium.launch(options))
    .catch(() => { throw new Error('Browser launch failed'); });
  const endpoint = new URL('/ua/ajax', url).href;
  let building, directory;
  const owners = new Map();
  let stopped, body, observedAt;
  let navigationFailed = false, ambiguous = false;
  const unique = form => form.request !== undefined && !ambiguous && !form.duplicate;

  function verified(form) {
    if (remote?.checks > 1) {
      diagnostic.status = ambiguous || form.duplicate ? 'post_ambiguous' : !form.request ? 'post_missing' : 'response_unverified';
    }
    if (!unique(form)) return false;
    try {
      const request = form.request;
      const response = request.existingResponse();
      return request.failure() === null && request.redirectedFrom() === null && request.redirectedTo() === null
        && response?.request() === request && response.url() === endpoint && response.status() === 200
        && response.fromServiceWorker() === false;
    } catch { return false; }
  }

  try {
    diagnostic.status = remote ? 'browser_setup_failed' : 'unknown';
    if (remote) diagnostic.failureStage = 'browser_page';
    const page = await browser.newPage({ locale: 'uk-UA', timezoneId: 'Europe/Kyiv', acceptDownloads: false });
    await remote?.configure(page, () => {
      if (stopped) return;
      stopped = 'resource_filter_failed';
      diagnostic.failureStage = 'resource_filter';
      remote.measure();
      page.close().catch(() => {});
    });
    diagnostic.status = 'unknown';
    function stopProxy() {
      stopped = 'proxy_failure';
      page.close().catch(() => {});
    }

    function lookupForm(request) {
      if (request.resourceType() !== 'xhr' || request.method() !== 'POST'
        || request.url() !== endpoint || request.frame() !== page.mainFrame()) return;
      const data = request.postData();
      if (data == null) return null;
      if (data === lookup.data) return building;
      if (data === lookup.directoryData) return directory;
    }

    diagnostic.failureStage = 'navigation';
    page.on('response', response => {
      const status = response.status();
      if (!stopped && options.proxy && status === 407) return stopProxy();
      if (stopped || !denials.includes(status) || !/(^|\.)dtek-krem\.com\.ua$/.test(new URL(response.url()).hostname)) return;
      stopped = httpFailure(status);
      diagnostic.deniedRequest = 'unknown';
      try {
        const request = response.request();
        if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
          diagnostic.deniedRequest = 'document';
          diagnostic.failureStage = 'navigation';
        } else {
          const form = lookupForm(request);
          if (form === undefined) diagnostic.deniedRequest = 'resource';
          else if (form && unique(form) && request === form.request) {
            diagnostic.deniedRequest = 'lookup';
            diagnostic.failureStage = form.stage;
          }
        }
      } catch { /* Missing frame or request evidence must not prevent the stop. */ }
      // Queue both reads before the denial destroys the page's CDP session.
      remote?.locate();
      remote?.measure();
      page.close().catch(() => {});
    });
    page.on('requestfailed', request => {
      try {
        if (!stopped && options.proxy && proxyErrors.has(request.failure()?.errorText)) return stopProxy();
        if (request.isNavigationRequest() && request.url() === url && request.frame() === page.mainFrame()
          && networkErrors.has(request.failure()?.errorText)) navigationFailed = true;
      } catch { /* Playwright can report failures without an available frame. */ }
    });
    const main = await timed(diagnostic, 'navigationMs', () => page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 }));
    const ukrainian = !remote || await remote.locate();
    if (stopped || main?.status() !== 200) {
      if (!stopped && denials.includes(main?.status())) diagnostic.deniedRequest = 'document';
      diagnostic.status = stopped ?? httpFailure(main?.status(), options.proxy);
      return null;
    }
    if (!ukrainian) {
      diagnostic.status = 'location_unverified';
      return null;
    }
    diagnostic.failureStage = 'readiness';
    if (page.url() !== url) return null;
    // Count only observer-owned starts, including pending and cancelled duplicates.
    page.on('request', request => {
      if (stopped) return;
      try {
        const form = lookupForm(request);
        if (form === null) ambiguous = true;
        const owner = form && owners.get(request.headers()['x-request-id']);
        if (owner && owner.stage === form.stage) {
          if (owner !== form) ambiguous = true;
          if (owner.request) owner.duplicate = true;
          owner.request = request;
          diagnostic.failureStage = owner.stage;
        }
      } catch { ambiguous = true; }
    });
    for (let i = 0; i < (remote?.checks ?? 1); i++) {
      if (i) {
        if (!await remote.next(page, url) || stopped || ambiguous || building.duplicate || directory.duplicate || page.url() !== url) return null;
        lookup = buildingLookup(inputs);
      }
      diagnostic.failureStage = 'readiness';
      if (remote) lookup.revalidate = true;
      building = { stage: 'request' };
      directory = { stage: 'directory' };
      owners.set(lookup.requestId, building);
      owners.set(lookup.directoryId, directory);
      if (remote?.checks > 1) diagnostic.status = 'lookup_interrupted';
      body = await timed(diagnostic, 'lookupMs', () => page.evaluate(selectBuilding, lookup));
      diagnostic.status = 'unknown';
      if (stopped) return null;
      if (body?.failure || body?.httpStatus !== undefined) {
        diagnostic.failureStage = body.failureStage ?? diagnostic.failureStage;
        const form = body.failureStage === 'directory' ? directory : building;
        if (denials.includes(body.httpStatus)) diagnostic.deniedRequest = unique(form) ? 'lookup' : 'unknown';
        const failed = body.httpStatus === 0 && unique(form) && networkErrors.has(form.request.failure()?.errorText);
        diagnostic.status = body.failure ?? (failed ? 'network_failure' : httpFailure(body.httpStatus, options.proxy));
        if (remote?.checks > 1 && body.httpStatus === 0 && !failed) diagnostic.status = 'no_http_status';
        return null;
      }
      if (page.url() !== url) {
        diagnostic.failureStage = 'readiness';
        return null;
      }
      observedAt = Date.now();
      if (remote?.checks > 1) {
        if (!admit() && !['not_fresh', 'stale'].includes(diagnostic.status)) return null;
        if (!await remote.record(observedAt, diagnostic.ageMs) || stopped) return null;
        diagnostic.status = 'unknown';
      }
    }
  } catch (error) {
    if (!stopped && diagnostic.navigationMs !== undefined && diagnostic.lookupMs === undefined) {
      if (error instanceof errors.TimeoutError) diagnostic.status = 'navigation_timeout';
      else if (navigationFailed) diagnostic.status = 'network_failure';
    }
    return null;
  } finally {
    try { await (remote ? remote.close() : browser.close()); }
    catch { throw new Error('Browser shutdown failed'); }
    if (stopped) diagnostic.status = stopped;
  }

  // The page can still report a denial or a duplicate while Chrome is shutting down.
  if (stopped) return null;
  return admit();

  function admit() {
    diagnostic.failureStage = 'directory';
    if (typeof body?.usedDirectory !== 'boolean' || body.usedDirectory && !verified(directory)) return null;
    diagnostic.failureStage = 'request';
    if (!verified(building)) return null;
    diagnostic.failureStage = 'record';
    const sample = addressObservation(body, observedAt, diagnostic);
    if (sample && remote && diagnostic.ageMs >= 300_000) {
      diagnostic.status = 'not_fresh';
      return null;
    }
    return sample;
  }
}

if (import.meta.main) {
  const brightData = process.argv[2] === 'bright-data';
  const inputs = ['DTEK_CITY', 'DTEK_STREET', 'DTEK_BUILDING'].map(key => process.env[key]);
  if (brightData || inputs.some(Boolean)) {
    const diagnostic = { status: 'internal_error' };
    const start = performance.now();
    try {
      if (inputs.some(value => !value?.trim() || value.length > 120 || /[\r\n]/.test(value))) throw new Error();
      const remote = brightData ? (await import('./bright-data.js')).browserApi(process.env, diagnostic) : undefined;
      const sample = jobObservation(await observe(inputs, await import('playwright-core'), diagnostic, process.env, remote));
      if (!sample) process.exitCode = 1;
      else if (!brightData) appendFileSync(process.env.GITHUB_OUTPUT, 'observation=' + sample + '\n');
    } catch {
      if (!['launch_failed', 'invalid_browser_api'].includes(diagnostic.status)) diagnostic.status = 'internal_error';
      process.exitCode = 1;
    } finally {
      diagnostic.totalMs = Math.round(performance.now() - start);
      reportAddress('observe', diagnostic);
    }
  }
}
