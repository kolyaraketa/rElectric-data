import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { advance, emptyState, render } from '../src/state.js';
import { validateCheckpoint } from '../src/checkpoint.js';
import { readRegionalUpdates } from '../src/regional-updates.js';

const at = Date.parse('2026-12-28T06:59:24Z');
const date = at / 1000;
const dtek = { type: 'channel', id: -1001234567890, username: 'dtek_ua' };
const ua = { type: 'channel', id: -1001234567891, username: 'Ukrenergo' };
const env = { REGIONAL_BOT_TOKEN: '123456:offline_reader_only', DTEK_CHANNEL_ID: String(dtek.id), UKRENERGO_CHANNEL_ID: String(ua.id) };
const text = 'Київщина: тривають екстрені відключення';
const clear = 'Київщина: екстрені відключення скасовано';
const post = { message_id: 5002, chat: dtek, sender_chat: dtek, date, text };
const row = { revision: 'a'.repeat(40), blob: null, at: new Date(at).toISOString(), json: null };
const initial = advance(emptyState(), [row], at).state;
const apply = (state, read, ms = at) => advance(state, [], ms, ms, read.announcements).state;
const updates = (...messages) => messages.map((m, i) => ({ update_id: 50 + i,
  [m.edit_date === undefined ? 'channel_post' : 'edited_channel_post']: m }));
const response = result => Response.json({ ok: true, result });
const read = (...messages) => readRegionalUpdates(env, async () => response(updates(...messages)));

test('the reader runs only on a configured publication and keeps the credential out of Git children', async () => {
  const load = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  const yaml = load('.github/workflows/prepare.yml');
  const [other, publish] = yaml.split('      - name: Publish a consistent snapshot');
  assert.doesNotMatch(other, /REGIONAL_BOT_TOKEN/);
  for (const setting of ['secrets.REGIONAL_BOT_TOKEN', 'vars.DTEK_CHANNEL_ID', 'vars.UKRENERGO_CHANNEL_ID']) {
    assert.ok(publish.includes(setting));
  }
  const script = load('src/prepare.js');
  assert.ok(script.includes('delete process.env.REGIONAL_BOT_TOKEN'));
  assert.ok(script.indexOf('delete process.env.REGIONAL_BOT_TOKEN') < script.indexOf('readPublication(repo)'));
  assert.ok(script.indexOf('acknowledge') > script.indexOf('publishAddressClock(repo'));
  for (const config of [{}, { REGIONAL_BOT_TOKEN: env.REGIONAL_BOT_TOKEN }, { ...env, REGIONAL_BOT_TOKEN: 'a/b' },
    { ...env, UKRENERGO_CHANNEL_ID: env.DTEK_CHANNEL_ID },
    { ...env, DTEK_CHANNEL_ID: '-123', UKRENERGO_CHANNEL_ID: '' }]) {
    let called = false;
    const result = await readRegionalUpdates(config, () => { called = true; });
    assert.equal(called, false);
    assert.equal(result.announcements, undefined);
  }
});

test('read only the pinned channel messages and explicitly confirm only that page after consumption', async () => {
  const calls = [];
  const request = async (url, options) => {
    calls.push({ url, ...options, body: JSON.parse(options.body) });
    if (calls.at(-1).body.offset) return response([]);
    return response([{ update_id: 80, channel_post: { chat: ua, message_id: 5792, date, caption: text } },
      { update_id: 84, channel_post: post }]);
  };
  const one = await readRegionalUpdates({ ...env, DTEK_CHANNEL_ID: '' }, request);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.telegram.org/bot' + env.REGIONAL_BOT_TOKEN + '/getUpdates');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].redirect, 'error');
  assert.ok(calls[0].signal instanceof AbortSignal);
  assert.deepEqual(calls[0].body, { limit: 100, timeout: 1, allowed_updates: ['channel_post', 'edited_channel_post'] });
  assert.deepEqual(one.announcements, [{ source: 'ukrenergo', id: 5792, publishedAt: at, text }]);
  // Losing the publisher before acknowledgement leaves the original page available.
  const again = await readRegionalUpdates(env, request);
  assert.deepEqual(calls[1].body, calls[0].body);
  const state = apply(initial, again);
  validateCheckpoint(state);
  assert.equal(state.emergency.regional.source, 'dtek');
  assert.equal(apply(state, again), state);
  await again.acknowledge();
  assert.equal(calls[2].body.offset, 85);
  assert.equal(calls[2].body.limit, 1);
  for (const value of [env.REGIONAL_BOT_TOKEN, text, dtek.username, String(ua.id)]) {
    assert.ok(!JSON.stringify(render(state)).includes(value));
  }
});

test('provider clocks survive out-of-order revisions, duplicate delivery and an equal-time authority tie', async () => {
  const edit = { ...post, edit_date: date + 60, text: clear };
  const order = { ...post, chat: ua, sender_chat: ua, message_id: 5792, date: date + 60 };
  for (const batch of [[post, edit, order], [order, edit, post, post]]) {
    const result = await read(...batch);
    const state = apply(initial, result, at + 60000);
    validateCheckpoint(state);
    assert.deepEqual(state.emergency.regional, { kind: 'cancelled', generation: 2, source: 'dtek', at: at + 60000,
      dtek: 5002, ukrenergo: 0 });
    assert.equal(apply(state, result, at + 60000), state);
  }
  const active = apply(initial, await read(post));
  const delayed = apply(active, await read({ ...post, edit_date: date + 120 }, edit), at + 120000);
  assert.equal(delayed.emergency.regional.at, at + 120000);
  assert.equal(delayed.emergency.regional.kind, 'order');
  assert.ok(delayed.emergency.regional.generation > active.generation);
});

test('untrusted, absent, stale and ambiguous messages cannot create or clear a restriction', async () => {
  const active = apply(initial, await read(post));
  const next = { ...post, message_id: 5003, text: clear, date: date + 900 };
  const now = at + 900000;
  for (const bad of [
    { chat: { ...dtek, id: ua.id } }, { chat: { ...dtek, username: 'dtek' } }, { chat: { ...dtek, type: 'group' } },
    { sender_chat: ua }, { forward_origin: { type: 'channel', chat: ua } }, { is_automatic_forward: true }, { via_bot: {} },
    { message_id: 0 }, { message_id: Number.MAX_SAFE_INTEGER }, { message_id: '5003' }, { message_id: 7.5 }, { date: date + 901 }, { date: at }, { date },
    { date: null }, { edit_date: null }, { edit_date: next.date }, { caption: text }, { text: 'x'.repeat(4097) },
    { text: 'Київ: екстрені відключення скасовано' }, { text: clear + ', однак у Бучанському районі обмеження зберігаються' },
    { text: 'UPD: ' + clear }, { text: '' }, { text: undefined },
  ]) {
    const page = await read({ ...next, ...bad });
    assert.equal(apply(active, page, now), active, JSON.stringify(bad));
    assert.equal(apply(initial, page, now), initial, JSON.stringify(bad));
  }
  const noClock = await readRegionalUpdates(env, async () => response([{ update_id: 1, edited_channel_post: next }]));
  assert.equal(apply(active, noClock, now), active);
  assert.equal(apply(active, await read(), now), active);
  for (const conflict of [{ ...next, text }, { ...next, date: next.date - 1 }]) {
    const page = await read(next, conflict, { ...next, chat: ua, sender_chat: ua, text });
    assert.equal(apply(active, page, now).emergency.regional.source, 'ukrenergo');
  }
});

test('response failures and a failed acknowledgement never change the last accepted evidence or leak source data', async t => {
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')));
  const active = apply(initial, await read(post));
  for (const request of [
    async () => { throw Error(env.REGIONAL_BOT_TOKEN); },
    async () => { throw new DOMException('timed out', 'TimeoutError'); },
    ...[403, 409, 429, 503].map(status => async () => new Response('private', { status })),
    async () => new Response('<html>stale preview</html>'),
    async () => new Response('{', { headers: { 'content-type': 'application/json' } }),
    async () => Response.json({ ok: false, result: updates(post) }),
    async () => response([{ channel_post: post }]), async () => response({}),
    async () => response([...updates(post), ...updates(post)]),
    async () => response(updates(...Array(101).fill(post))),
    async () => Response.json({ ok: true, result: updates(post), extra: 'x'.repeat(1024 * 1024) }),
  ]) {
    const failed = await readRegionalUpdates(env, request);
    assert.equal(failed.acknowledge, undefined);
    assert.equal(apply(active, failed), active);
  }
  let calls = 0;
  const page = await readRegionalUpdates(env, async () => ++calls === 1 ? response(updates(post)) : new Response('private', { status: 403 }));
  await page.acknowledge();
  assert.equal(calls, 2);
  assert.ok(warnings.length > 0);
  for (const secret of [env.REGIONAL_BOT_TOKEN, 'private', text]) assert.ok(!warnings.join('').includes(secret));
  assert.equal(apply(active, await read(post)), active);
});

test('transport reordering preserves provider order and acknowledges exactly the highest received update', async () => {
  const page = updates(post, { ...post, message_id: 5003, text: clear, date: date + 60 }).reverse();
  const offsets = [];
  const result = await readRegionalUpdates(env, async (_, init) => {
    offsets.push(JSON.parse(init.body).offset);
    return response(offsets.length === 1 ? page : updates(post));
  });
  assert.equal(apply(initial, result, at + 60000).emergency.regional.kind, 'cancelled');
  await result.acknowledge();
  assert.deepEqual(offsets, [undefined, 52]);
});

test('only a successful empty poll establishes a silent baseline once', async () => {
  const empty = await read();
  const baseline = apply(initial, empty);
  assert.equal(baseline.emergency.regional.kind, 'unknown');
  assert.equal(apply(baseline, empty), baseline);
  assert.equal(apply(baseline, await read(post)).emergency.regional.kind, 'order');
});
