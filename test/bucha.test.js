import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { validateCheckpoint } from '../src/checkpoint.js';
import { hash } from '../src/schedule.js';
import { advance, emptyState, render } from '../src/state.js';

const historical = JSON.parse(readFileSync(new URL('fixtures/attention.json', import.meta.url)));
const dec2 = prefix => historical.find(({ sha }) => sha.startsWith(prefix));
const dec3 = {
  sha: 'a6307a9713492814ac9ad70a6b8cd5b7a5349672', blob: '1767b14da9a9576a7117cfa420140b6238796be1',
  at: '2026-12-03T08:03:43Z', lastUpdated: '2026-12-03T08:01:33.553Z',
  hash: 'cbe107ee8b7c729b1184f8e246963a1ebb4bd28050c4473b243abcbf583324c5', text: dec2('dd471d7').text,
};
const dec7 = [
  {
    sha: '44cfafc4824a406d3cebf9da29576c217b8b9d6c',
    blob: '0f62da87a1552558bd1e5dd67f447e85e9be4028',
    at: '2026-12-07T08:21:21Z',
    lastUpdated: '2026-12-07T08:21:08.493Z',
    hash: 'be6cc4d0f2bb977abe76c61601c3b1d4e6797cfc3adaf43b40eb1d3fcec4d67a',
    text: 'За наказом НЕК Укренерго 07.12 діють стабілізаційні відключення електроенергії.\nЧерез аварію в мережі знеструмлені частково Броварський та Бучанський райони. Тут графіки не діють.',
  },
  {
    sha: '76f976fbb34c047c262de344bee7ef6341539950',
    blob: 'fa5103864c4cef84aaf410771cfc958b95bb3657',
    at: '2026-12-07T08:26:11Z',
    lastUpdated: '2026-12-07T08:25:56.472Z',
    hash: '52c1865a4d093358f171d5513e3349b63a2c14987ed704754c07245606c59799',
    text: 'За наказом НЕК Укренерго 07.12 діють стабілізаційні відключення електроенергії.\nЧерез аварію в мережі знеструмлено частково Бориспільський район. Тут графіки не діють.',
  },
];
const dec10 = {
  sha: '50c3ba8726ad487119414c665072c2eacf341efa', blob: '4e170500984daa008894eed636fd5e5f0174cd62',
  at: '2026-12-10T09:01:32Z', lastUpdated: '2026-12-10T09:01:21.425Z',
  hash: 'a38091291e88fe5d96723af099337d4f07b8ed8295f739503354486fd2d074b9',
  text: 'За наказом НЕК Укренерго 10.12 діють стабілізаційні відключення електроенергії.\nЧерез аварію в мережі знеструмлені частково Бучанський, Фастівський та Обухівський райони. Тут графіки не діють.',
};
const start = Date.parse('2026-12-03T08:00:00Z');
const stabilization = 'За наказом НЕК Укренерго 03.12 діють стабілізаційні відключення електроенергії.';
const order = 'За розпорядженням НЕК Укренерго в Бучанському районі застосовуються екстрені відключення.';
const local = 'Через аварію в мережі знеструмлено частково Бучанський район. Тут графіки не діють.';
const cancel = 'У Бучанському районі скасовано екстрені відключення.';
const repair = 'У Бучанському районі усунено аварію в електромережі.';

function harness() {
  let state = emptyState();
  let index = 0;
  const snapshot = () => JSON.parse(render(state)['v1/snapshot.json']).emergency.bucha;
  function observe(source, minute = index) {
    index++;
    const row = source !== null && typeof source === 'object' ? source : {
      at: new Date(start + minute * 60_000).toISOString(), sha: (index + 1).toString(16).padStart(40, '0'),
      blob: 'b'.repeat(40), text: source, hash: source == null ? null : hash(source),
    };
    const { sha: revision, blob, at, lastUpdated = at, text } = row;
    if (text != null) assert.equal(hash(text), row.hash);
    state = advance(state, [{ revision, blob, at, json: { regionId: 'kyiv-region', lastUpdated,
      lastUpdateStatus: { status: 'parsed', ok: true, code: 200, at: lastUpdated },
      meta: { schemaVersion: '1.0.0', attentionHash: row.hash }, attention: { text } } }], Date.parse(at)).state;
    validateCheckpoint(state);
    return snapshot();
  }
  return { observe, tick(at) { state = advance(state, [], at).state; validateCheckpoint(state); return snapshot(); },
    restartFromLegacy() {
      state = JSON.parse(JSON.stringify(state));
      delete state.bucha;
      delete state.emergency.bucha;
      delete state.notice.buchaAnchor;
      validateCheckpoint(state);
    } };
}

test('December 2 local failure and emergency order followed by repeated December 3 DTEK text', () => {
  const { observe } = harness();
  const failure = observe(dec2('cad59ec'));
  assert.deepEqual(failure.notices.map(n => [n.kind, n.text]), [['local', local]]);
  const restriction = observe(dec2('92d7222'));
  assert.deepEqual(restriction.notices.map(n => n.kind), ['order']);
  const [first] = restriction.notices;
  const updated = observe(dec2('ba710d0')).notices[0];
  assert.equal(updated.generation, first.generation);
  assert.equal(updated.text, order);
  assert.deepEqual(observe(dec2('dd471d7')), { restricted: true, notices: [] });
  assert.deepEqual(observe(dec3), { restricted: true, notices: [] });
  const fromDec3 = harness().observe(dec3);
  assert.equal(fromDec3.notices[0].text, order);
});

test('local scopes and unrelated text stay out of the notification', () => {
  const { observe } = harness();
  const multi = observe(dec2('0044ca0'));
  assert.equal(multi.notices[0].text, 'Через аварію в мережі частково знеструмлено Бучанський район. Тут графіки не діють.');
  const ignored = harness().observe(stabilization + '\nЧерез аварію в мережі знеструмлено частково Фастівський район.');
  assert.deepEqual(ignored, { restricted: false, notices: [] });
  const partial = harness().observe('У Бучанській громаді сталася локальна аварія в мережі.');
  assert.equal(partial.notices[0].kind, 'local');
  assert.equal(partial.notices[0].text, 'У Бучанській громаді сталася локальна аварія в мережі.');
});

test('December 10 projects only the partial Bucha network failure from the source bulletin', () => {
  const projection = harness().observe(dec10);
  assert.equal(projection.restricted, true);
  assert.deepEqual(projection.notices.map(({ kind, text }) => [kind, text]), [['local',
    'Через аварію в мережі частково знеструмлено Бучанський район. Тут графіки не діють.']]);
  assert.equal(projection.recoveryContext, undefined);
});

test('overlapping restrictions require affirmative clearance of the last applicable cause', () => {
  const { observe } = harness();
  assert.deepEqual(observe(order + '\n' + local).notices.map(n => n.kind), ['order', 'local']);
  assert.deepEqual(observe(cancel), { restricted: true, notices: [] });
  assert.deepEqual(observe(null), { restricted: true, notices: [] });
  assert.deepEqual(observe(repair).notices.map(n => n.kind), ['repaired']);

  const reverse = harness().observe;
  reverse(order + '\n' + local);
  assert.deepEqual(reverse(repair), { restricted: true, notices: [] });
  assert.deepEqual(reverse(cancel).notices.map(n => n.kind), ['cancelled']);
});

test('expired or ambiguous evidence holds the last confirmed restriction', () => {
  const { observe, tick } = harness();
  const timed = 'До 10:02 у Бучанському районі діють екстрені відключення.';
  assert.equal(observe(timed).notices[0].text, timed);
  assert.deepEqual(tick(start + 3 * 60_000), { restricted: true, notices: [] });
  assert.deepEqual(observe(stabilization + '\nУ Бучанському районі скасовано не всі екстрені відключення.', 4),
    { restricted: true, notices: [] });
  assert.deepEqual(observe(stabilization, 5).notices.map(n => n.kind), ['cancelled']);
  const loss = harness().observe;
  loss(local);
  assert.deepEqual(loss(stabilization).notices.map(n => n.kind), ['schedules']);
});

test('new episodes and changes of Bucha coverage get a new generation', () => {
  const { observe } = harness();
  const partialOrder = 'У частині Бучанського району застосовуються екстрені відключення.';
  const partial = observe(partialOrder);
  const full = observe(order);
  assert.equal(partial.notices[0].text, partialOrder);
  assert.equal(full.notices[0].text, order);
  assert.ok(full.notices[0].generation > partial.notices[0].generation);
  observe(cancel);
  assert.ok(observe(order).notices[0].generation > full.notices[0].generation);
});

test('an unresolved network location or explicit schedule suspension defeats generic stabilization', () => {
  for (const ambiguous of ['Через аварію в мережі знеструмлено частину області.',
    'У Бучанському районі графіки відключень не діють.',
    'У Фастівському районі локальна аварія. Тут графіки не діють. У Бучанському районі графіки не діють.']) {
    const { observe } = harness();
    observe(local);
    assert.deepEqual(observe(stabilization + '\n' + ambiguous), { restricted: true, notices: [] }, ambiguous);
  }
});

test('local incident evidence can be partial at a city and an oblast-wide order stays applicable', () => {
  const { observe } = harness();
  const both = observe('По всій Київській області діють екстрені відключення. У Бучі сталася аварія на електромережі.');
  assert.deepEqual(both.notices.map(n => n.kind), ['order', 'local']);
  const cityRepair = 'У Бучі усунено аварію в електромережі.';
  assert.deepEqual(observe(cityRepair), { restricted: true, notices: [] });
  assert.deepEqual(observe(cancel), { restricted: true, notices: [] });
  assert.deepEqual(observe(repair).notices.map(n => n.kind), ['repaired']);
});

test('a city or community exception cannot clear a district-wide order', () => {
  const { observe } = harness();
  observe(order);
  const exception = 'У всій Київській області застосовуються екстрені відключення, крім Бучанської громади.';
  assert.deepEqual(observe(exception).notices.map(n => n.kind), ['order']);
  assert.deepEqual(observe('У Київській області в Ірпені скасовано екстрені відключення.'), { restricted: true, notices: [] });
  assert.deepEqual(harness().observe('У Київській області в Ірпені застосовуються екстрені відключення.'),
    { restricted: false, notices: [] });
});

test('a combined repair and emergency order clause does not announce restoration', () => {
  const { observe } = harness();
  observe(local);
  const mixed = 'У Бучанському районі усунено аварію в електромережі та застосовуються екстрені відключення.';
  assert.deepEqual(observe(mixed).notices.map(n => n.kind), ['order']);
  assert.deepEqual(observe(repair), { restricted: true, notices: [] });
  assert.deepEqual(observe(cancel).notices.map(n => n.kind), ['cancelled']);
});

test('an explicit order cancellation cannot override an explicit schedule suspension', () => {
  const { observe } = harness();
  observe(order);
  assert.deepEqual(observe(cancel + ' У Бучанському районі графіки не діють.'), { restricted: true, notices: [] });
});

test('retiring an affirmative local episode lets a repeated relative-time notice start a new one', () => {
  const { observe } = harness();
  const timed = 'До 10:30 ' + local;
  const first = observe(timed).notices[0];
  assert.equal(first.text, timed);
  assert.deepEqual(observe(repair).notices.map(n => n.kind), ['repaired']);
  const next = observe(timed, 24 * 60).notices[0];
  assert.equal(next.kind, 'local');
  assert.ok(next.generation > first.generation);
});

test('an ambiguous legacy checkpoint preserves a confirmed Bucha order during upgrade', () => {
  const { observe, restartFromLegacy, tick } = harness();
  observe(order);
  observe(cancel + ' У Бучанському районі є аварія в мережі.');
  restartFromLegacy();
  assert.deepEqual(tick(start + 60_000), { restricted: true, notices: [] });
  assert.deepEqual(observe(order), { restricted: true, notices: [] });
});

test('an expired prior clause cannot veto a current affirmative order', () => {
  const { observe } = harness();
  const result = observe('02.12 у Бучанському районі скасовано екстрені відключення. 03.12 у Бучанському районі діють екстрені відключення.');
  assert.deepEqual(result.notices.map(n => n.kind), ['order']);
});

test('December 7 projects stabilization context only on the Bucha recovery', () => {
  const { observe, tick } = harness();
  const context = 'За наказом НЕК Укренерго 07.12 діють стабілізаційні відключення електроенергії.';
  const [active] = observe(dec7[0]).notices;
  assert.equal(active.kind, 'local');
  assert.equal(active.text, 'Через аварію в мережі частково знеструмлено Бучанський район. Тут графіки не діють.');
  const restored = observe(dec7[1]);
  assert.equal(restored.restricted, false);
  const [recovery] = restored.notices;
  assert.equal(recovery.kind, 'schedules');
  assert.equal(restored.recoveryContext, context);
  assert.ok(recovery.generation > active.generation);
  assert.deepEqual(tick(recovery.at + 60_000), restored);
  assert.deepEqual(tick(recovery.validUntil), { restricted: false, notices: [] });
});

test('preserves source wording, date, and hours only for applicable stabilization context', () => {
  const hours = 'За наказом НЕК Укренерго 03.12 з 09:10 до 11:13 діють стабілізаційні відключення електроенергії.';
  const unrelated = 'У Фастівському районі діють стабілізаційні відключення електроенергії.';
  const suggestion = 'Просимо економно споживати електроенергію.';
  const { observe } = harness();
  assert.equal(observe([hours, unrelated, order, suggestion].join('\n')).notices[0].text, order);
  const cancelled = observe([cancel, unrelated, suggestion].join('\n'));
  assert.equal(cancelled.notices[0].kind, 'cancelled');
  assert.equal(cancelled.recoveryContext, undefined);
  const repairCase = harness().observe;
  repairCase(local);
  const repaired = repairCase([repair, hours, suggestion].join('\n'));
  assert.equal(repaired.notices[0].kind, 'repaired');
  assert.equal(repaired.recoveryContext, hours);
});
