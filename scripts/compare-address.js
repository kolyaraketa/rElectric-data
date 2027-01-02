import { spawnSync } from 'node:child_process';
import { writeSync } from 'node:fs';
import { isIP } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import { browserOptions } from './observe-address.js';

// Fixed inventory for this manual experiment only. A listing does not establish egress.
const candidates = [
  'http://185.235.135.27:8080', 'http://195.138.88.88:8080', 'socks5://213.231.47.254:1080',
  'socks5://176.32.1.8:1080', 'socks5://193.218.118.128:1080', 'socks5://5.58.131.22:1080',
  'socks5://91.225.170.25:1080', 'socks5://62.80.164.86:1080', 'http://188.190.177.47:8989',
];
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

async function probe(browser, source) {
  const page = await browser.newPage({ locale: 'uk-UA', timezoneId: 'Europe/Kyiv', acceptDownloads: false });
  try {
    const response = await page.goto(source, { timeout: 10_000 });
    if (response?.status() === 407) return { status: 'authentication_required' };
    if (response?.status() === 429) sources.delete(source);
    if (!response?.ok()) return { status: 'neutral_http_error', http: response?.status() };
    const result = response.url() === source && egress(await response.json());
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
    for (const source of sources) {
      const time = Date.now();
      const result = await probe(browser, source);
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
  return entry.status;
}

export async function compare(check, observe) {
  const first = await check(0, {});
  const baseline = observe(0, {});
  if (['launch_failed', 'internal_error'].includes(baseline)) return;
  let limited = baseline === 'rate_limited', repeat, control = false;
  const networks = new Set();
  for (const [index, server] of candidates.entries()) {
    if (index >= 3 && networks.size >= 2) break;
    const id = index + 1, env = { DTEK_PROXY_SERVER: server };
    const exit = await check(id, env);
    if (limited || !exit || exit.ip === first?.ip) continue;
    if (exit.country === 'UA') {
      if (networks.size >= 2 || networks.has(exit.asn)) continue;
      networks.add(exit.asn);
    } else if (control) continue;
    else control = true;
    const time = Date.now();
    const status = observe(id, env);
    if (status === 'rate_limited') { limited = true; continue; }
    await check(0, {});
    const after = observe(0, {});
    limited = after === 'rate_limited';
    if (exit.country === 'UA' && status === 'ok' && baseline !== 'ok' && after !== 'ok') {
      repeat ??= { id, env, time, exit };
    }
  }
  if (limited || !repeat) return;
  await wait(Math.max(0, repeat.time + 300_000 - Date.now()));
  if (!await check(0, {}) || observe(0, {}) === 'rate_limited') return;
  const exit = await check(repeat.id, repeat.env);
  if (exit?.country !== 'UA' || exit.ip !== repeat.exit.ip || observe(repeat.id, repeat.env) === 'rate_limited') return;
  await check(0, {});
  observe(0, {});
}

if (import.meta.main) {
  const { chromium } = await import('playwright-core');
  if (!['DTEK_CITY', 'DTEK_STREET', 'DTEK_BUILDING'].every(key => process.env[key]?.trim())) process.exit(1);
  await compare((id, env) => preflight(chromium, id, env), observeRoute);
}
