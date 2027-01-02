import { setTimeout as wait } from 'node:timers/promises';

const blockedTypes = ['Image', 'Font', 'Media', 'Stylesheet'];

// Eleven observations leave time for setup and shutdown inside the one-hour session.
export function checkCount(env) {
  const raw = env.BRIGHT_DATA_CHECKS ?? '1';
  return /^(?:[1-9]|1[01])$/.test(raw) ? Number(raw) : 0;
}

// Only the explicitly selected diagnostic can open a managed browser.
export function browserApi(env, diagnostic, sleep = wait) {
  const { BRIGHT_DATA_BROWSER_USERNAME: user, BRIGHT_DATA_BROWSER_PASSWORD: password } = env;
  const evidence = diagnostic.browserApi = {};
  const checks = checkCount(env);
  let browser, client, location, measurement, closing;
  let firstAt, lastAt;

  async function connect(chromium) {
    if (!checks || env.BRIGHT_DATA_FREE_CHECK !== 'true' || !/^brd-customer-\w+-zone-\w+$/.test(user)
      || !password || /\s/.test(password)) {
      diagnostic.status = 'invalid_browser_api';
      throw new Error('Invalid Browser API configuration');
    }
    const auth = Buffer.from(user + '-country-ua:' + password).toString('base64');
    diagnostic.failureStage = 'browser_connect';
    try {
      browser = await chromium.connectOverCDP('wss://brd.superproxy.io:9222', {
        headers: { Authorization: 'Basic ' + auth }, timeout: 30_000,
      });
    } catch (error) {
      if (error?.name === 'TimeoutError') diagnostic.failureStage = 'connect_timeout';
      throw new Error('Browser API connection failed');
    }
    process.once('SIGTERM', terminate);
    return browser;
  }

  async function configure(page, onFilterError) {
    diagnostic.failureStage = 'browser_version';
    evidence.version = browser.version();
    diagnostic.failureStage = 'cdp_session';
    client = await page.context().newCDPSession(page);
    diagnostic.failureStage = 'ad_filter';
    await client.send('Unblocker.enableAdBlock', { version: '2', mode: 'full' });
    diagnostic.failureStage = 'resource_filter';
    client.on('Fetch.requestPaused', async ({ requestId, resourceType }) => {
      try {
        if (blockedTypes.includes(resourceType)) {
          await client.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
        } else await client.send('Fetch.continueRequest', { requestId });
      } catch {
        if (!closing && !page.isClosed()) onFilterError();
      }
    });
    await client.send('Fetch.enable', { patterns: blockedTypes.map(resourceType => ({ resourceType })) });
  }

  // Leave time for disconnection during the five-second termination grace.
  async function read(command) {
    try { return await Promise.race([client.send(command), wait(1500, undefined, { ref: false })]); }
    catch { return undefined; }
  }

  async function locate() {
    location ??= read('Proxy.getGeolocation');
    const result = (await location)?.result;
    const country = result?.country, asn = result?.asn?.asnum, version = result?.ip_version;
    if (typeof country !== 'string' || !/^[a-z]{2}$/i.test(country) || !Number.isSafeInteger(asn)
      || asn < 1 || asn > 4294967295 || ![4, 6].includes(version)) return false;
    evidence.country = country.toUpperCase();
    evidence.asn = asn;
    evidence.ipVersion = version;
    return evidence.country === 'UA';
  }

  async function measure(final = true) {
    if (!client) return;
    if (final) measurement ??= read('Browser.getBandwidth');
    const bytes = (await (measurement ?? read('Browser.getBandwidth')))?.bandwidth;
    if (!Number.isSafeInteger(bytes?.total) || bytes.total < (evidence.provisionalBytes ?? 0)) {
      if (final && evidence.provisionalBytes !== undefined) evidence.incomplete = true;
      return false;
    }
    evidence.provisionalBytes = bytes?.total;
    evidence.payloadBytes = bytes?.payload_bytes;
    evidence.warmupBytes = bytes?.before_session;
    evidence.overheadBytes = bytes?.overhead_bytes;
    evidence.sessionBytes = bytes?.session_bytes;
    evidence.clientHiddenBytes = bytes?.client_hidden_bytes;
    evidence.sessionBreakdown = bytes?.session_breakdown;
    evidence.warmupBreakdown = bytes?.before_session_breakdown;
    return true;
  }

  async function record(observedAt, ageMs) {
    if (!Number.isSafeInteger(ageMs) || ageMs < 0 || lastAt !== undefined && observedAt - lastAt < 300_000) {
      diagnostic.status = 'not_fresh';
      return false;
    }
    const beforeBytes = evidence.provisionalBytes;
    if (!await measure(false)) {
      diagnostic.status = 'meter_unavailable';
      return false;
    }
    firstAt ??= observedAt;
    lastAt = observedAt;
    const readings = evidence.readings ??= [];
    readings.push({ spanMs: observedAt - firstAt, ageMs, beforeBytes, bytes: evidence.provisionalBytes });
    // Measure the next scheduled slot even after an old update, never accept a partial series.
    if (readings.length === checks && readings.some(row => row.ageMs >= 300_000)) {
      diagnostic.status = 'not_fresh';
      return false;
    }
    return true;
  }

  async function next(page, url) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    page.once('close', abort);
    try {
      diagnostic.failureStage = 'interval';
      diagnostic.status = 'session_ended';
      delete diagnostic.ageMs;
      if (page.isClosed()) return false;
      const pause = ms => sleep(ms, undefined, { signal: controller.signal });
      await pause(150_000);
      // A CDP meter read alone does not establish that the route still works.
      diagnostic.failureStage = 'interval_probe';
      diagnostic.status = 'probe_failed';
      const reachable = await page.evaluate(async expected => {
        if (globalThis.location.href !== expected) return false;
        const response = await fetch(expected, { method: 'HEAD', cache: 'no-store', redirect: 'error',
          mode: 'same-origin', signal: AbortSignal.timeout(8000) });
        return response.status === 200;
      }, url);
      if (!reachable) return false;
      diagnostic.failureStage = 'interval';
      diagnostic.status = 'session_ended';
      await pause(Math.max(0, lastAt + 300_000 - Date.now()));
      location = undefined;
      if (!await locate()) {
        diagnostic.status = 'location_unverified';
        return false;
      }
      // Separate background traffic, including the HEAD, from the next fresh lookup.
      if (!await measure(false)) {
        diagnostic.status = 'meter_unavailable';
        return false;
      }
      diagnostic.status = 'unknown';
      return true;
    } finally { page.off('close', abort); }
  }

  function close() {
    closing ??= measure().finally(() => browser.close()).finally(() => process.off('SIGTERM', terminate));
    return closing;
  }

  function terminate() {
    close().catch(() => { process.exitCode = 1; });
  }

  return { connect, configure, locate, measure, close, checks, record, next };
}
