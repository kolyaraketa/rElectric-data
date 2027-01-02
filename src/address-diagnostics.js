import { writeSync } from 'node:fs';

const capture = new Set(['ok', 'launch_failed', 'navigation_timeout', 'lookup_timeout', 'unauthorized', 'forbidden', 'rate_limited',
  'invalid_route', 'invalid_proxy', 'invalid_proxy_credentials', 'unsupported_proxy_protocol', 'unsupported_proxy_auth',
  'proxy_failure', 'observation_timeout', 'invalid_browser_api', 'browser_setup_failed', 'resource_filter_failed', 'location_unverified',
  'server_error', 'other_http_error', 'network_failure', 'access_challenge', 'address_unresolved', 'unavailable',
  'meter_unavailable', 'not_fresh', 'session_ended',
  'probe_failed', 'lookup_interrupted', 'no_http_status', 'post_ambiguous', 'post_missing', 'response_unverified',
  'invalid_response', 'unsupported', 'stale', 'internal_error']);
const deniedRequests = new Set(['document', 'resource', 'lookup', 'unknown']);
const failureStages = new Set(['browser_connect', 'connect_timeout', 'browser_page', 'browser_version', 'cdp_session', 'ad_filter', 'resource_filter', 'interval',
  'interval_probe', 'navigation', 'readiness', 'directory', 'request', 'response', 'record']);
const publisher = new Set(['ok', 'missing_transfer', 'invalid_transfer', 'stale', 'rejected', 'deferred']);

// Numeric secret masks can reveal matching substrings and invalidate JSON numbers.
function duration(ms, total) {
  if (ms < (total ? 5000 : 1000)) return 'fast';
  if (ms < (total ? 15000 : 5000)) return 'normal';
  if (ms < (total ? 30000 : 10000)) return 'slow';
  return 'unusually_slow';
}

// Construct a new record. Never serialize the input, browser errors or page-supplied strings.
export function reportAddress(stage, diagnostic, write = writeSync) {
  try {
    if (stage !== 'observe' && stage !== 'publish') return;
    const observing = stage === 'observe';
    const { status } = diagnostic;
    const entry = { event: 'address', stage, status: (observing ? capture : publisher).has(status) ? status : 'unknown' };
    if (observing) {
      const { deniedRequest, failureStage } = diagnostic;
      if (deniedRequests.has(deniedRequest)) entry.deniedRequest = deniedRequest;
      if (status !== 'ok' && failureStages.has(failureStage)) entry.failureStage = failureStage;
      for (const key of ['startup', 'navigation', 'lookup', 'total']) {
        const value = diagnostic[key + 'Ms'];
        if (Number.isSafeInteger(value) && value >= 0 && value <= 120_000) entry[key] = duration(value, key === 'total');
      }
      if (diagnostic.browserApi) {
        const data = diagnostic.browserApi;
        const fields = entry.browserApi = {};
        if (data.incomplete === true) fields.incomplete = true;
        const encode = value => String(value).replace(/\d/g, digit => '~' + 'ABCDEFGHIJ'[digit]);
        if (typeof data.version === 'string' && /^\d{1,4}(\.\d{1,6}){3}$/.test(data.version)) fields.version = encode(data.version);
        if (typeof data.country === 'string' && /^[A-Z]{2}$/.test(data.country)) fields.country = data.country;
        for (const key of ['asn', 'ipVersion', 'provisionalBytes', 'payloadBytes', 'warmupBytes', 'overheadBytes',
          'sessionBytes', 'clientHiddenBytes']) {
          if (Number.isSafeInteger(data[key]) && data[key] >= 0) fields[key] = encode(data[key]);
        }
        if (Array.isArray(data.readings) && data.readings.length <= 11) {
          fields.readings = data.readings.flatMap(row => {
            if (![row?.spanMs, row?.ageMs, row?.bytes].every(n => Number.isSafeInteger(n) && n >= 0)) return [];
            const result = { spanMs: encode(row.spanMs), ageMs: encode(row.ageMs), bytes: encode(row.bytes) };
            if (Number.isSafeInteger(row.beforeBytes) && row.beforeBytes >= 0 && row.beforeBytes <= row.bytes) {
              result.beforeBytes = encode(row.beforeBytes);
            }
            return [result];
          });
        }
        for (const key of ['sessionBreakdown', 'warmupBreakdown']) {
          for (const type of ['document', 'script', 'stylesheet', 'image', 'font', 'media', 'other']) {
            const bytes = data[key]?.[type];
            if (Number.isSafeInteger(bytes) && bytes >= 0) (fields[key] ??= {})[type] = encode(bytes);
          }
        }
      }
    }
    const age = diagnostic.ageMs;
    if (Number.isSafeInteger(age) && age >= 0 && age <= 86_400_000) {
      entry.providerAge = age < 300_000 ? 'fresh' : age < 600_000 ? 'aging' : age < 900_000 ? 'near_expiry' : 'stale';
    }
    // Only the lookup step has a separate diagnostic descriptor. Its stdout and stderr stay discarded.
    write(observing ? 3 : 1, JSON.stringify(entry) + '\n');
  } catch { /* Diagnostics cannot affect the observation or publication. */ }
}
