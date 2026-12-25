import { appendFileSync } from 'node:fs';
import { addressObservation, jobObservation } from '../src/address.js';
import { reportAddress } from '../src/address-diagnostics.js';

const url = 'https://www.dtek-krem.com.ua/ua/shutdowns';

const networkErrors = new Set(['net::ERR_NAME_NOT_RESOLVED', 'net::ERR_CONNECTION_RESET', 'net::ERR_CONNECTION_CLOSED',
  'net::ERR_CONNECTION_REFUSED', 'net::ERR_CONNECTION_TIMED_OUT', 'net::ERR_TIMED_OUT', 'net::ERR_INTERNET_DISCONNECTED',
  'net::ERR_ADDRESS_UNREACHABLE', 'net::ERR_NETWORK_CHANGED']);

export function buildingLookup([city, street, house]) {
  const form = new URLSearchParams({ method: 'getHomeNum' });
  for (const [i, [key, value]] of [['city', city], ['street', street], ['house_num', house], ['updateFact', '']].entries()) {
    form.set('data[' + i + '][name]', key);
    form.set('data[' + i + '][value]', value);
  }
  return { city, street, house, data: form.toString() };
}

// Run in the public form's own page. Do not return the street directory or other buildings.
export async function selectBuilding({ city, street, house, data }) {
  if (location.href !== 'https://www.dtek-krem.com.ua/ua/shutdowns') return { failure: 'unknown' };
  if (document.querySelector('iframe[src*="/bframe"],#challenge-form')
    || /captcha|verify you are human/i.test(document.title)) return { failure: 'access_challenge' };
  if (document.querySelector('iframe[src*="_Incapsula_Resource"]')
    || /incident id|request unsuccessful|access denied|just a moment/i.test(document.title)) return { failure: 'unknown' };
  const directory = typeof DisconSchedule !== 'undefined' && DisconSchedule?.streets;
  const isMap = value => Object.prototype.toString.call(value) === '[object Object]';
  const text = value => typeof value === 'string' && value.trim() !== '';
  if (!directory || typeof window.jQuery?.ajax !== 'function') return { failure: 'invalid_response' };
  const streets = directory[city];
  if (!Array.isArray(streets) || !streets.includes(street)) {
    const valid = isMap(directory) && Object.entries(directory).every(([key, list]) =>
      text(key) && Array.isArray(list) && list.every(text));
    return { failure: valid ? 'address_unresolved' : 'invalid_response' };
  }
  let oversized = false;
  const { body, status, reason } = await new Promise(resolve => window.jQuery.ajax({
    url: '/ua/ajax', type: 'POST', data, dataType: 'json', timeout: 12_000, global: false,
    xhrFields: { onprogress(event) {
      if (event.loaded > 1024 * 1024) {
        oversized = true;
        event.target.abort();
      }
    } },
  }).done((body, _, xhr) => resolve({ body, status: xhr.status }))
    .fail((xhr, reason) => resolve({ status: xhr?.status, reason })));
  if (reason === 'timeout') return { failure: 'lookup_timeout' };
  if (oversized || reason === 'parsererror') return { failure: 'invalid_response' };
  if (status === 0 && reason !== 'error') return { failure: 'unknown' };
  if (status !== 200) return Number.isInteger(status) ? { httpStatus: status } : { failure: 'unknown' };
  if (body?.result === false || body?.showCurOutageParam === false || body?.showUserGroup === false) return { failure: 'unavailable' };
  if (!isMap(body?.data)) return { failure: 'invalid_response' };
  const { result, showCurOutageParam, showUserGroup, updateTimestamp } = body;
  if (!Object.hasOwn(body.data, house)) {
    // Inspect unrelated records only on a miss. They cannot veto an exact match.
    const stamp = typeof updateTimestamp === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d (\d\d)\.(\d\d)\.(20\d\d)$/.exec(updateTimestamp);
    const date = stamp && [stamp[3], stamp[2], stamp[1]].join('-');
    const valid = isMap(body) && result === true && showCurOutageParam === true && showUserGroup === true
      && date && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().startsWith(date)
      && Object.entries(body.data).every(([key, value]) => {
        const records = Array.isArray(value) ? value : [value];
        return text(key) && records.length > 0 && records.length <= 2 && records.every(record => isMap(record)
          && ['type', 'sub_type', 'start_date', 'end_date'].every(field => typeof record[field] === 'string')
          && (record.sub_type_reason === null || Array.isArray(record.sub_type_reason)
            && record.sub_type_reason.length <= 2 && record.sub_type_reason.every(text)));
      });
    return { failure: valid ? 'address_unresolved' : 'invalid_response' };
  }
  return { result, showCurOutageParam, showUserGroup, updateTimestamp, selected: body.data[house] };
}

function httpFailure(status) {
  if (!Number.isInteger(status) || status < 100 || status > 599) return 'unknown';
  if (status === 403) return 'forbidden';
  if (status === 429) return 'rate_limited';
  return status >= 500 ? 'server_error' : 'other_http_error';
}

async function timed(diagnostic, key, run) {
  const start = performance.now();
  try { return await run(); }
  finally { diagnostic[key] = Math.round(performance.now() - start); }
}

export async function observe(inputs, { chromium, errors }, diagnostic) {
  diagnostic.status = 'launch_failed';
  const browser = await timed(diagnostic, 'startupMs', () => chromium.launch({
    channel: 'chrome', chromiumSandbox: true, headless: true, timeout: 15_000,
    env: { HOME: process.env.HOME, PATH: process.env.PATH, LANG: 'C.UTF-8' },
  }));
  let stopped;
  let navigationFailed = false;
  try {
    diagnostic.status = 'unknown';
    const page = await browser.newPage({ locale: 'uk-UA', timezoneId: 'Europe/Kyiv', acceptDownloads: false });
    page.on('response', response => {
      if ([401, 403, 429].includes(response.status()) && /(^|\.)dtek-krem\.com\.ua$/.test(new URL(response.url()).hostname)) {
        stopped ??= httpFailure(response.status());
        page.close().catch(() => {});
      }
    });
    page.on('requestfailed', request => {
      try {
        if (request.isNavigationRequest() && request.url() === url && request.frame() === page.mainFrame()
          && networkErrors.has(request.failure()?.errorText)) navigationFailed = true;
      } catch { /* Playwright can report failures without an available frame. */ }
    });
    const main = await timed(diagnostic, 'navigationMs', () => page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 }));
    if (stopped || main?.status() !== 200) {
      diagnostic.status = stopped ?? httpFailure(main?.status());
      return null;
    }
    if (page.url() !== url) return null;
    const lookup = buildingLookup(inputs);
    const endpoint = new URL('/ua/ajax', url).href;
    let match, ambiguous = false;
    // Count starts, including pending and cancelled duplicates. Only the exact form can identify our XHR.
    page.on('request', request => {
      try {
        if (request.resourceType() !== 'xhr' || request.method() !== 'POST'
          || request.url() !== endpoint || request.frame() !== page.mainFrame()) return;
        const data = request.postData();
        if (data == null) ambiguous = true;
        else if (data === lookup.data) {
          if (match) ambiguous = true;
          match = request;
        }
      } catch { ambiguous = true; }
    });
    const body = await timed(diagnostic, 'lookupMs', () => page.evaluate(selectBuilding, lookup));
    if (stopped || body?.failure || body?.httpStatus !== undefined) {
      const failed = body?.httpStatus === 0 && !ambiguous && networkErrors.has(match?.failure()?.errorText);
      diagnostic.status = stopped ?? body.failure ?? (failed ? 'network_failure' : httpFailure(body.httpStatus));
      return null;
    }
    return addressObservation(body, Date.now(), diagnostic);
  } catch (error) {
    if (stopped) diagnostic.status = stopped;
    else if (diagnostic.navigationMs !== undefined && diagnostic.lookupMs === undefined) {
      if (error instanceof errors.TimeoutError) diagnostic.status = 'navigation_timeout';
      else if (navigationFailed) diagnostic.status = 'network_failure';
    }
    return null;
  } finally {
    await browser.close();
  }
}

if (import.meta.main) {
  const inputs = ['DTEK_CITY', 'DTEK_STREET', 'DTEK_BUILDING'].map(key => process.env[key]);
  if (inputs.some(Boolean)) {
    const diagnostic = { status: 'internal_error' };
    const start = performance.now();
    try {
      if (inputs.some(value => !value?.trim() || value.length > 120 || /[\r\n]/.test(value))) throw new Error();
      const sample = jobObservation(await observe(inputs, await import('playwright-core'), diagnostic));
      if (!sample) process.exitCode = 1;
      else appendFileSync(process.env.GITHUB_OUTPUT, 'observation=' + sample + '\n');
    } catch {
      if (diagnostic.status !== 'launch_failed') diagnostic.status = 'internal_error';
      process.exitCode = 1;
    } finally {
      diagnostic.totalMs = Math.round(performance.now() - start);
      reportAddress('observe', diagnostic);
    }
  }
}
