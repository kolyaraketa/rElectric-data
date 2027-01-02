import { setTimeout as wait } from 'node:timers/promises';

const blockedTypes = ['Image', 'Font', 'Media', 'Stylesheet'];

// Eleven observations leave time for setup and shutdown inside the one-hour session.
export function checkCount(env) {
  const raw = env.BRIGHT_DATA_CHECKS ?? '1';
  return /^(?:[1-9]|1[01])$/.test(raw) ? Number(raw) : 0;
}

function optionalScript(url) {
  const asset = URL.parse(url);
  if (!asset) return false;
  if (asset.origin === 'https://www.dtek-krem.com.ua'
    && /\/(?:main|vendor[s]?|app|bundle|common|site|plugins|frontend)(?:[.-](?:min|bundle|[a-f0-9]{6,}))*\.js$/i.test(asset.pathname)) return true;
  if (/(^|\.)(googletagmanager\.com|google-analytics\.com|doubleclick\.net|maps\.googleapis\.com|maps\.gstatic\.com|connect\.facebook\.net|hotjar\.com|clarity\.ms|youtube\.com)$/.test(asset.hostname)) return true;
  return /\/(?:jquery[.-])?(?:swiper|slick|bootstrap|select2|fancybox|owl\.carousel|inputmask|moment|highcharts|chart|leaflet|lightbox|flatpickr|datepicker|aos|wow|popper)(?:[.-][\w.-]+)?\.js$/i.test(asset.pathname);
}

// Only the explicitly selected diagnostic can open a managed browser.
export function browserApi(env, diagnostic, sleep = wait) {
  const { BRIGHT_DATA_BROWSER_USERNAME: user, BRIGHT_DATA_BROWSER_PASSWORD: password } = env;
  const evidence = diagnostic.browserApi = {};
  const checks = checkCount(env);
  let browser, client, location, measurement, closing;
  let firstAt, lastAt, lastBytes;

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
    diagnostic.failureStage = 'resource_filter';
    client.on('Fetch.requestPaused', async ({ requestId, resourceType, request }) => {
      try {
        if (blockedTypes.includes(resourceType) || resourceType === 'Script' && optionalScript(request.url)) {
          await client.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
        } else await client.send('Fetch.continueRequest', { requestId });
      } catch {
        if (!closing && !page.isClosed()) onFilterError();
      }
    });
    await client.send('Fetch.enable', { patterns: [...blockedTypes, 'Script'].map(resourceType => ({ resourceType })) });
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
    if (!Number.isSafeInteger(bytes?.total) || bytes.total < (evidence.provisionalBytes ?? 0)) return false;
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
    if (ageMs >= 300_000 || lastAt !== undefined && observedAt - lastAt < 300_000) {
      diagnostic.status = 'not_fresh';
      return false;
    }
    if (!await measure(false)) {
      diagnostic.status = 'meter_unavailable';
      return false;
    }
    firstAt ??= observedAt;
    lastAt = observedAt;
    evidence.spanMs = observedAt - firstAt;
    evidence.maxAgeMs = Math.max(evidence.maxAgeMs ?? 0, ageMs);
    evidence.freshChecks = (evidence.freshChecks ?? 0) + 1;
    evidence.firstBytes ??= evidence.provisionalBytes;
    if (lastBytes !== undefined) {
      evidence.peakIncrementBytes = Math.max(evidence.peakIncrementBytes ?? 0, evidence.provisionalBytes - lastBytes);
    }
    lastBytes = evidence.provisionalBytes;
    return true;
  }

  async function next(page) {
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
      // Check the meter before the provider's five-minute idle cutoff.
      if (!await measure(false)) {
        diagnostic.status = 'meter_unavailable';
        return false;
      }
      await pause(Math.max(0, lastAt + 300_000 - Date.now()));
      location = undefined;
      if (!await locate()) {
        diagnostic.status = 'location_unverified';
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
