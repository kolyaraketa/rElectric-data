import { spawnSync } from 'node:child_process';
import { writeSync } from 'node:fs';
import { isIP } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import { browserOptions } from './observe-address.js';

const trace = 'https://www.cloudflare.com/cdn-cgi/trace';
const sources = new Set(['https://ipwho.is/', 'https://ipinfo.io/json']);
const connectionErrors = new Set(['ERR_PROXY_CONNECTION_FAILED', 'ERR_TUNNEL_CONNECTION_FAILED',
  'ERR_SOCKS_CONNECTION_FAILED', 'ERR_SOCKS_CONNECTION_HOST_UNREACHABLE', 'ERR_CONNECTION_RESET',
  'ERR_CONNECTION_CLOSED', 'ERR_CONNECTION_REFUSED', 'ERR_TIMED_OUT', 'ERR_CONNECTION_TIMED_OUT',
  'ERR_CERT_AUTHORITY_INVALID', 'ERR_CERT_COMMON_NAME_INVALID', 'ERR_NAME_NOT_RESOLVED']);

function log(route, stage, start, fields) {
  const row = { ...fields, route, stage, at: new Date(start).toISOString(), durationMs: Date.now() - start };
  // Keep public IPs and timings digit-free in Actions, like the existing job clocks.
  writeSync(3, 'comparison ' + JSON.stringify(row).replace(/\d/g, n => '~' + 'ABCDEFGHIJ'[n]) + '\n');
}

export function egress(body) {
  const ip = body?.ip, country = body?.country_code ?? body?.country;
  const asn = body?.connection?.asn ?? Number(/^AS(\d+) /.exec(body?.org)?.[1]);
  if (!isIP(ip) || typeof country !== 'string' || !/^[A-Z]{2}$/.test(country)
    || !Number.isSafeInteger(asn) || asn < 1 || asn > 4294967295) return null;
  return { ip, country, asn };
}

export function warpTrace(text) {
  const ip = /^ip=([a-f0-9:.]+)$/im.exec(text)?.[1];
  const warp = /^warp=(on|off|plus)$/m.exec(text)?.[1];
  return isIP(ip) && warp ? { ip, warp } : null;
}

async function probe(browser, source) {
  const page = await browser.newPage({ locale: 'uk-UA', timezoneId: 'Europe/Kyiv', acceptDownloads: false });
  try {
    const response = await page.goto(source, { timeout: 10_000 });
    if (response?.status() === 407) return { status: 'authentication_required' };
    if (response?.status() === 429) sources.delete(source);
    if (!response?.ok()) return { status: 'neutral_http_error', http: response?.status() };
    const result = response.url() === source && (source === trace
      ? warpTrace(await response.text()) : egress(await response.json()));
    return result ? { status: 'ok', ...result } : { status: 'invalid_neutral_response' };
  } catch (error) {
    const code = /net::(ERR_[A-Z_]+)/.exec(error.message)?.[1];
    if (/^ERR_(PROXY_AUTH_|INVALID_AUTH_CREDENTIALS)/.test(code)) return { status: 'authentication_required' };
    return { status: connectionErrors.has(code) ? code : error.name === 'TimeoutError' ? 'timeout' : 'neutral_failure' };
  } finally { await page.close(); }
}

async function preflight(chromium, id, env) {
  const start = Date.now();
  const browser = await chromium.launch(browserOptions(env)).catch(() => null);
  if (!browser) {
    log(id, 'preflight', start, { status: 'launch_failed' });
    throw Error('Browser launch failed');
  }
  try {
    for (const source of [trace, ...sources]) {
      const time = Date.now();
      const result = await probe(browser, source);
      if (source === trace) {
        log(id, 'trace', time, { source, ...result });
        if (result.warp !== (id ? 'on' : 'off')) return;
        continue;
      }
      log(id, 'preflight', time, { source, ...result });
      if (result.status === 'ok') return result;
      if (result.status === 'authentication_required') break;
    }
  } finally { await browser.close(); }
  log(id, 'excluded', start, { status: 'no_verified_exit' });
}

function observeRoute(id, env) {
  const { HOME, PATH, DTEK_CITY, DTEK_STREET, DTEK_BUILDING } = process.env;
  const start = Date.now();
  const child = spawnSync(process.execPath, ['scripts/diagnose-address.js', id ? 'proxy' : 'direct'], {
    env: { HOME, PATH, DTEK_CITY, DTEK_STREET, DTEK_BUILDING, ...env },
    stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', timeout: 60_000,
  });
  // Only the observer's allowlisted diagnostic descriptor reaches this pipe.
  const entry = child.stdout ? JSON.parse(child.stdout) : { status: 'internal_error' };
  const validated = child.status === 0 && entry.status === 'ok';
  log(id, 'observation', start, { ...entry, validated });
  return !validated && entry.status === 'ok' ? 'internal_error' : entry.status;
}

export async function compare(check, observe, server, pause = wait) {
  if (server !== 'socks5://127.0.0.1:40000') throw Error('Unexpected WARP endpoint');
  const proxy = { DTEK_PROXY_SERVER: server };
  const stop = ['rate_limited', 'access_challenge', 'launch_failed', 'internal_error'];
  for (let round = 0; round < 2; round++) {
    const direct = await check(0, {});
    if (!direct) return false;
    const warp = await check(1, proxy);
    if (!warp || warp.ip === direct.ip) return false;
    if (stop.includes(observe(0, {}))) return true;
    const start = performance.now();
    const status = observe(1, proxy);
    if (status === 'rate_limited') return true;
    if (!await check(0, {})) return false;
    if (stop.includes(observe(0, {})) || status !== 'ok' || round) return true;
    await pause(Math.max(0, 300_000 - (performance.now() - start)));
  }
}

if (import.meta.main) {
  const { chromium } = await import('playwright-core');
  if (!['DTEK_CITY', 'DTEK_STREET', 'DTEK_BUILDING'].every(key => process.env[key]?.trim())) process.exit(1);
  if (!await compare((id, env) => preflight(chromium, id, env), observeRoute, process.env.DTEK_PROXY_SERVER)) {
    process.exitCode = 1;
  }
}
