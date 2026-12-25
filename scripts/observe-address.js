import { appendFileSync } from 'node:fs';
import { addressObservation, jobObservation } from '../src/address.js';

const url = 'https://www.dtek-krem.com.ua/ua/shutdowns';

// Run in the public form's own page. Do not return the street directory or other buildings.
export async function selectBuilding([city, street, house]) {
  if (location.href !== 'https://www.dtek-krem.com.ua/ua/shutdowns'
    || document.querySelector('iframe[src*="_Incapsula_Resource"],iframe[src*="/bframe"],#challenge-form')
    || /incident id|request unsuccessful|captcha|access denied|just a moment|verify you are human/i.test(document.title)) return null;
  const streets = typeof DisconSchedule !== 'undefined' && DisconSchedule?.streets?.[city];
  if (!Array.isArray(streets) || !streets.includes(street) || !window.jQuery?.ajax) return null;
  const form = new URLSearchParams({ method: 'getHomeNum' });
  for (const [i, [key, value]] of [['city', city], ['street', street], ['house_num', house], ['updateFact', '']].entries()) {
    form.set('data[' + i + '][name]', key);
    form.set('data[' + i + '][value]', value);
  }
  const body = await new Promise(resolve => window.jQuery.ajax({
    url: '/ua/ajax', type: 'POST', data: form.toString(), dataType: 'json', timeout: 12_000, global: false,
    xhrFields: { onprogress(event) { if (event.loaded > 1024 * 1024) event.target.abort(); } },
  }).done((json, _, xhr) => resolve(xhr.status === 200 ? json : null)).fail(() => resolve(null)));
  if (!body?.data || typeof body.data !== 'object' || Array.isArray(body.data) || !Object.hasOwn(body.data, house)) return null;
  const { result, showCurOutageParam, showUserGroup, updateTimestamp } = body;
  return { result, showCurOutageParam, showUserGroup, updateTimestamp, selected: body.data[house] };
}

async function observe(inputs) {
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ channel: 'chrome', chromiumSandbox: true, headless: true, timeout: 15_000,
    env: { HOME: process.env.HOME, PATH: process.env.PATH, LANG: 'C.UTF-8' } });
  try {
    const page = await browser.newPage({ locale: 'uk-UA', timezoneId: 'Europe/Kyiv', acceptDownloads: false });
    let stopped = false;
    page.on('response', response => {
      if ([401, 403, 429].includes(response.status()) && /(^|\.)dtek-krem\.com\.ua$/.test(new URL(response.url()).hostname)) {
        stopped = true;
        page.close().catch(() => {});
      }
    });
    const main = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
    if (stopped || main?.status() !== 200 || page.url() !== url) return null;
    const body = await page.evaluate(selectBuilding, inputs);
    return stopped ? null : addressObservation(body, Date.now());
  } finally {
    await browser.close();
  }
}

if (import.meta.main) {
  const inputs = ['DTEK_CITY', 'DTEK_STREET', 'DTEK_BUILDING'].map(key => process.env[key]);
  if (inputs.some(Boolean)) {
    try {
      if (inputs.some(value => !value?.trim() || value.length > 120 || /[\r\n]/.test(value))) throw new Error();
      const sample = jobObservation(await observe(inputs));
      if (!sample) throw new Error();
      appendFileSync(process.env.GITHUB_OUTPUT, 'observation=' + sample + '\n');
    } catch {
      // Browser errors and request bodies may contain private values.
      process.exitCode = 1;
    }
  }
}
