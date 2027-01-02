import { setTimeout as wait } from 'node:timers/promises';

const blockedTypes = ['Image', 'Font', 'Media'];

// Only the explicitly selected diagnostic can open a managed browser.
export function browserApi(env, diagnostic) {
  const { BRIGHT_DATA_BROWSER_USERNAME: user, BRIGHT_DATA_BROWSER_PASSWORD: password } = env;
  const evidence = diagnostic.browserApi = {};
  let browser, client, location, measurement, closing;

  async function connect(chromium) {
    if (env.BRIGHT_DATA_FREE_CHECK !== 'true' || !/^brd-customer-\w+-zone-\w+$/.test(user)
      || !password || /\s/.test(password)) {
      diagnostic.status = 'invalid_browser_api';
      throw new Error('Invalid Browser API configuration');
    }
    const auth = Buffer.from(user + '-country-ua:' + password).toString('base64');
    browser = await chromium.connectOverCDP('wss://brd.superproxy.io:9222', {
      headers: { Authorization: 'Basic ' + auth }, timeout: 15_000,
    });
    process.once('SIGTERM', terminate);
    return browser;
  }

  async function configure(page, onFilterError) {
    diagnostic.failureStage = 'browser_version';
    evidence.version = browser.version();
    diagnostic.failureStage = 'cdp_session';
    client = await page.context().newCDPSession(page);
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
    // Match by type so document, script and lookup requests never need interception.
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

  async function measure() {
    if (!client) return;
    measurement ??= read('Browser.getBandwidth');
    const bytes = (await measurement)?.bandwidth;
    evidence.provisionalBytes = bytes?.total;
    evidence.payloadBytes = bytes?.payload_bytes;
    evidence.warmupBytes = bytes?.before_session;
    evidence.overheadBytes = bytes?.overhead_bytes;
    evidence.sessionBytes = bytes?.session_bytes;
    evidence.clientHiddenBytes = bytes?.client_hidden_bytes;
    evidence.sessionBreakdown = bytes?.session_breakdown;
    evidence.warmupBreakdown = bytes?.before_session_breakdown;
  }

  function close() {
    closing ??= measure().finally(() => browser.close()).finally(() => process.off('SIGTERM', terminate));
    return closing;
  }

  function terminate() {
    close().catch(() => { process.exitCode = 1; });
  }

  return { connect, configure, locate, measure, close };
}
