import assert from 'node:assert/strict';
import test from 'node:test';
import { withAddress } from '../src/address.js';
import { validateCheckpoint } from '../src/checkpoint.js';
import { classifyRegional } from '../src/regional.js';
import { advance, emptyState, render } from '../src/state.js';

// Decisive excerpts from dtek_ua and Ukrenergo. #4685's edit clock is simulated.
const start = 'за командою Укренерго застосовані екстрені відключення';
const end = 'повертаємось до графіків, екстрені відключення скасовано';
const districts = 'Київщина: ' + start + ' у Білоцерківському, Бучанському, Обухівському, Фастівському районах';
const cases = [
  [4600, '10-11T07:00:17', 'Київ та Київська область: ' + start, 'order'],
  [4601, '10-11T07:57:20', 'Київ: ' + end, null],
  [4602, '10-11T08:08:13', 'Київська область: ' + end, 'cancelled'],
  [4677, '10-23T07:45:31', 'Київ та Київська область: ' + start, 'order'],
  [4678, '10-23T10:47:00', 'Київщина: повертаємось до графіків відключень', 'cancelled'],
  [4685, '10-24T07:49:28', districts, 'order'],
  [4685, '10-24T07:49:28', districts + '\nНагадаємо, під час екстрених відключень графіки не діють.\nUPD: екстрені відключення скасовані', 'cancelled', '10-24T08:55:29'],
  [4992, '12-24T12:48:55', 'Київщина: ' + start + ' по всій області', 'order'],
  [5001, '12-27T10:30:45', 'Київ: енергетикам вдалося стабілізувати ситуацію, повертаємось до графіків відключень', null],
  [5002, '12-28T06:59:24', 'Київ, а також Броварський, Бориспільський, Вишгородський та Бучанський райони області: ' + start, 'order'],
  [5005, '12-29T10:00:53', 'Київ та Київська область: за командою Укренерго тривають екстрені відключення. Графіки не діють.', 'order'],
  [5792, '12-29T11:16:37', 'Знеструмлення на Одещині та аварійні відключення у трьох областях і столиці.\nУ Києві, Київській, Чернігівській та Черкаській областях діють аварійні відключення електроенергії.', 'order'],
  [5006, '12-29T11:17:34', 'Одещина: фіксуються відключення світла під час повітряної тривоги', null],
  [5008, '12-29T15:22:45', 'Київська область: особливо складна ситуація зі світлом у Бучанському, Вишгородському, Бориспільському та Броварському районах. Через масштабні пошкодження енергосистеми після обстрілів в області продовжують діяти екстрені відключення.', 'order'],
  [5793, '12-29T15:48:49', 'Київ та Київщина: ситуація з електропостачанням станом на вечір 29 грудня.\nСтаном на вечір аварійні відключення тривають.', 'order'],
  [5794, '12-29T18:35:26', 'Електропостачання: прогноз на 30 грудня\nУ Києві та області поки немає можливості повернутися до планових графіків — продовжують діяти аварійні відключення.', 'order'],
];
const clock = time => Date.parse('2026-' + time + 'Z');
const posts = cases.map(([id, time, text, expected, edit]) => {
  const post = { id, source: id >= 5792 ? 'ukrenergo' : 'dtek', text, publishedAt: clock(time),
    ...(edit && { editedAt: clock(edit) }) };
  test(post.source + ' #' + id + (edit ? ' edited' : ''), () => assert.equal(classifyRegional(text), expected));
  return post;
});

const minute = 60_000;
function step(state, now, batch, kind) {
  const rows = state.cursor ? [] : [{ revision: 'a'.repeat(40), blob: null, at: new Date(now).toISOString(), json: null }];
  const result = advance(state, rows, now, now, batch);
  const input = kind && [kind, now - now % minute, now].join(',');
  const next = withAddress(state, result, input, now).state;
  validateCheckpoint(next);
  const files = render(next);
  assert.deepEqual(JSON.parse(files['v1/snapshot.json']).emergency.regional, next.emergency.regional);
  assert.deepEqual(JSON.parse(files['v1/emergency.json']).regional, next.emergency.regional);
  return next;
}

function checkRevision(state, now, batch) {
  const updated = step(state, now, batch);
  assert.deepEqual(updated.emergency, state.emergency);
  assert.equal(updated.lastDigest, state.lastDigest);
  assert.equal(step(updated, now, batch), updated);
  return updated;
}

test('a timed return across bulletin lines cannot close an active order at 19:12 Kyiv', () => {
  const now = Date.parse('2026-12-30T19:12:00+02:00');
  const order = { ...posts[10], publishedAt: now - minute };
  const state = step(emptyState(), order.publishedAt, [order]);
  const clear = 'Екстрені відключення скасовано.';
  const observe = text => step(state, now, [{ ...order, id: order.id + 1, publishedAt: now, text }]).emergency.regional.kind;
  for (const text of [
    'Київщина з 21:00:\n' + clear,
    'Київщина з 21.00:\n' + clear,
    'Київщина:\nЗ 21:00\n' + clear,
    'Київщина:\n' + clear + '\nЗ 21:00.',
    'Київщина завтра:\n' + clear,
    'Київщина:\n' + clear + '\nПісля уточнення часу.',
    'Київщина:\n' + clear + '\nЧерез годину.',
    'Київщина:\n' + clear + '\nЧерез дві години.',
    'Київщина з наступного дня:\n' + clear,
    'Київщина:\n' + clear + '\nОрієнтовно з вечора.',
  ]) {
    assert.equal(classifyRegional(text), null, text);
    assert.equal(observe(text), 'order', text);
  }
  assert.equal(observe('Київщина:\n' + clear), 'cancelled');
  assert.equal(classifyRegional('Київщина з 21:00:\n' + clear + '\nUPD: Київщина:\n' + clear), 'cancelled');
  assert.equal(observe('Одещина з 21:00:\n' + clear + '\nКиївщина:\n' + clear), 'cancelled');
});

test('a denied, prospective or geographically qualified return cannot close an order', () => {
  for (const text of [
    'Київщина: не припинено аварійні відключення.',
    'Київщина: екстрені відключення не скасовані, до графіків не повертаємось.',
    'Київщина: ще не скасовано екстрені відключення.',
    'Київщина: не було скасовано екстрені відключення.',
    'Київщина: з 21:00 повертаємося до графіків.',
    'Київщина: екстрені відключення скасовано з 18.00.',
    'Київщина: повертаємось до графіків після 20:00.',
    'Київщина: повертаємось до графіків через годину.',
    'Київщина: екстрені відключення скасовано, за винятком Бучі.',
    'Київщина: крім Бучанського району, екстрені відключення скасовано.',
    'Київщина: екстрені відключення скасовано. У Бучі обмеження залишаються.',
    'Київщина: повертаємось до графіків. Це не стосується Ірпеня.',
    'Київщина: повертаємось до графіків. Бучанський район залишається без змін.',
  ]) assert.notEqual(classifyRegional(text), 'cancelled', text);
});

test('flattened DTEK reminders and footers neither negate an order nor hide a scoped edit', () => {
  const reminder = ' Нагадаємо, під час екстрених відключень графіки не діють. ▪️ У разі змін будемо оперативно вас інформувати';
  for (const id of [4600, 4677, 4685, 4992, 5002]) {
    const text = posts.find(post => post.id === id).text + reminder;
    assert.equal(classifyRegional(text), 'order');
    assert.equal(classifyRegional(text + ' UPD: екстрені відключення скасовані'), 'cancelled');
    assert.equal(classifyRegional(text + ' UPD: у Києві екстрені відключення скасовані'), null);
  }
  for (const id of [4602, 4678]) {
    assert.equal(classifyRegional(posts.find(post => post.id === id).text + ' ▪️ У разі змін одразу повідомимо'), 'cancelled');
  }
  assert.equal(classifyRegional('Київщина:' + reminder), null);
});

test('cosmetic edits cannot resurrect an order after a later return from the other source', () => {
  const post = posts[10], now = post.publishedAt;
  const state = step(emptyState(), now, [post]);
  const clear = { ...post, source: 'ukrenergo', publishedAt: now + minute, text: 'Київщина: ' + end };
  const next = step(state, clear.publishedAt, [clear]);
  assert.equal(next.emergency.regional.kind, 'cancelled');
  const cosmetic = { ...post, editedAt: now + 2 * minute, text: post.text + ' Інформація.' };
  checkRevision(next, cosmetic.editedAt, [cosmetic]);
});

test('October activations and affirmative returns survive city-only reports and same-post edits', () => {
  let state = step(emptyState(), posts[0].publishedAt - minute, []);
  const transitions = [];
  for (const post of posts.slice(0, 7)) {
    const next = step(state, (post.editedAt ?? post.publishedAt) + minute, [post]);
    if (next.emergency.regional.generation !== state.emergency.regional.generation) transitions.push(next.emergency.regional.kind);
    state = next;
  }
  assert.deepEqual(transitions, ['order', 'cancelled', 'order', 'cancelled', 'order', 'cancelled']);
});

test('December 28–29 keeps one order through address failure, overlapping confirmations and synthetic repairs', () => {
  for (const first of [9, 10, 11]) {
    let state = step(emptyState(), posts[first].publishedAt - minute, []);
    for (const post of posts.slice(first)) {
      state = step(state, post.publishedAt + minute, [post]);
      assert.equal(state.emergency.regional.kind, 'order');
      assert.equal(state.emergency.regional.generation, 2);
      assert.equal(state.emergency.address, undefined);
    }
    const at = posts.at(-1).publishedAt;
    assert.equal(state.emergency.regional.at, at);
    state = step(state, at + 120 * minute, undefined, 'local');
    assert.equal(state.emergency.address.kind, 'local');
    state = step(state, at + 125 * minute, [], 'normal');
    assert.equal(state.emergency.address.kind, 'repaired');
    assert.equal(state.emergency.regional.kind, 'order');
    const clear = { source: 'dtek', id: 5010, text: 'Київщина: ' + end, publishedAt: at + 130 * minute };
    state = step(state, clear.publishedAt + minute, [clear]);
    assert.equal(state.emergency.regional.kind, 'cancelled');
    assert.equal(state.emergency.address.kind, 'repaired');
    assert.ok(!JSON.stringify(render(state)).includes('Київщина'));
  }
});

test('ignore ambiguity, partial scope, mixed geography, forecasts and non-affirmative wording', () => {
  for (const text of [
    'Київщина: екстрені відключення скасовано у Фастівському районі',
    'Київщина: екстрені відключення скасовані крім Бучанського району',
    'У частині Бучанського району екстрені відключення скасовано',
    'Київщина: у частині громад діють екстрені відключення',
    'Київщина: застосовано графіки відключень на 30 грудня',
    'Київщина: відновлено графіки відключень лише для промисловості',
    'Київська область: графіки не діють. У столиці екстрені відключення скасовано.',
    'Київщина: повертаємось до графіків у Києві',
    'Київщина: тривають екстрені відключення у Броварах',
    'Київщина: завтра діятимуть графіки. У Львові діють аварійні відключення',
    'Київщина: тривають екстрені відключення.\nUPD: скасовано екстрені відключення у Бориспільському районі',
    'Київщина: повертаємось до графіків за умови відновлення живлення',
    'Київщина: наразі неможливо сказати, коли повертаємось до графіків',
    'Київщина: тривають екстрені відключення в окремих громадах Бучанського району',
    'Київщина: екстрені відключення скасовано для бізнесу',
    'Київщина: екстрені відключення скасовано не для всіх',
    'Київщина: у Києві діють аварійні відключення',
    'Київщина: завтра повертаємось до графіків',
    'Київщина: екстрені відключення не скасовано',
    'Київщина: не діють аварійні відключення',
    'Київщина: можливі екстрені відключення. Графіки не діють.',
    'Київська область: ситуація складна. У Києві екстрені відключення скасовані.',
    'Київщина: тривають екстрені відключення, а у Києві повертаємось до графіків',
    'Київщина: тривають екстрені відключення.\nUPD: у Києві ' + end,
    'Київщина: тривають екстрені відключення.\nUPD: у частині районів ' + end,
    'Одещина: ' + start + '. На Київщині ремонтні роботи.',
    'У Києві та Одеській області діють аварійні відключення.',
  ]) assert.equal(classifyRegional(text), null, text);
  assert.equal(classifyRegional('У Бучанському районі скасовано екстрені відключення'), 'cancelled');
  assert.equal(classifyRegional('Київщина: за командою Укренерго застосовано графіки відключень'), 'cancelled');
});

test('order by official clocks, reject stale edits, untrusted fields, rollback and conflicting stale reports', () => {
  const post = posts[10], now = post.publishedAt;
  const baseline = step(emptyState(), now - minute, []);
  const state = step(baseline, now, [post]);
  for (const changes of [
    { id: 0 }, { source: 'mirror' }, { publishedAt: now + 1 }, { editedAt: now - 1 },
    { id: post.id - 1, editedAt: now + 1 }, { publishedAt: now - 1, id: post.id + 1 },
    { publishedAt: now - 60 * minute, editedAt: now + 1, id: post.id - 1 },
  ]) {
    const bad = { ...post, text: 'Київщина: ' + end, ...changes };
    assert.equal(step(state, now + (changes.editedAt ? 1 : 0), [bad]), state);
  }
  assert.equal(step(baseline, now + 15 * minute, [post]), baseline);
  const clear = { ...post, id: post.id + 1, publishedAt: now + minute, text: 'Київщина: ' + end };
  const other = { ...post, source: 'ukrenergo', publishedAt: clear.publishedAt };
  for (const batch of [[clear, other, post], [post, other, clear]]) {
    const next = step(state, now + minute, batch);
    assert.equal(next.emergency.regional.kind, 'cancelled');
    assert.equal(step(next, now + 2 * minute, [other]), next);
    for (const change of [{ kind: 'local' }, { text: 'unexpected' }, { at: now + 2 * minute }, { generation: 999 }]) {
      const damaged = structuredClone(next);
      Object.assign(damaged.emergency.regional, change);
      assert.throws(() => validateCheckpoint(damaged));
    }
  }
});

test('cosmetic updates cannot re-date evidence, while an authenticated change in status can', () => {
  const post = posts[10], now = post.publishedAt;
  const state = step(emptyState(), now, [post]);
  const cosmetic = { ...post, editedAt: now + 2 * minute, text: post.text + ' Інформація.' };
  checkRevision(state, cosmetic.editedAt, [cosmetic]);
  const clear = { ...post, text: 'Київщина: ' + end, editedAt: now + 16 * minute };
  const next = step(state, clear.editedAt, [clear]);
  assert.equal(next.emergency.regional.kind, 'cancelled');
  checkRevision(next, clear.editedAt, [post, cosmetic]);
  const older = { ...post, id: post.id - 1, editedAt: now + 17 * minute, text: post.text + '\nUPD: тривають екстрені відключення' };
  assert.equal(step(next, older.editedAt, [older]), next);
});

test('the same DTEK report wins a clock tie across batches and a later qualified Ukrenergo return can clear it', () => {
  const post = posts[10], now = post.publishedAt;
  const other = { ...post, source: 'ukrenergo', text: 'У Київській області скасовано аварійні відключення' };
  const state = step(emptyState(), now, [other]);
  const next = step(state, now, [post]);
  assert.equal(next.emergency.regional.kind, 'order');
  assert.equal(step(next, now, [other]), next);
  const after = step(next, now + minute, [{ ...other, id: other.id + 1, publishedAt: now + minute }]);
  assert.equal(after.emergency.regional.kind, 'cancelled');
});

const activeText = 'Київщина: тривають екстрені відключення';
const returnText = 'Київщина: екстрені відключення скасовано';

test('review 1 — scope belongs to a section, including exclusions and narrower settlements', () => {
  const clear = 'Екстрені відключення скасовано';
  const observe = text => classifyRegional(text);
  const ambiguous = [
    'Київщина.\nКиїв:\n' + clear,
    'Київщина.\nОдещина:\n' + clear,
    'Київщина: ' + clear + '. Крім Бучанського району.',
    'Київщина: ' + clear + '\nЗа винятком Бучанського району',
    'Бучанський район: ' + clear + ' у Бучанській громаді',
    'Бучанська громада Бучанського району: ' + clear,
    'Київщина: ' + clear + ' у Броварському та Бориспільському районах',
    activeText + '\nUPD: Київ:\n' + clear,
    activeText + '\nUPD: Одещина.\n' + clear,
    activeText + '\nUPD: ' + clear + '\nУ Бучанському районі обмеження залишаються.',
    activeText + '\nUPD: ' + clear + ', окрім Бучанського району',
  ];
  assert.deepEqual(ambiguous.map(observe), ambiguous.map(() => null));
  assert.equal(observe('Київ: ' + clear + '.\nКиївщина: тривають екстрені відключення.'), 'order');
  assert.equal(observe('Одещина: тривають екстрені відключення.\nКиївська область: ' + clear), 'cancelled');
  assert.equal(observe('Київщина: ' + clear + ' у Броварському районі.\nУ Бучанському районі тривають екстрені відключення.'), 'order');
  assert.equal(observe('Київщина:\nБучанський район:\n' + clear), 'cancelled');
});

test('review 4 — per-source edit meaning survives intervening authoritative evidence and restart', () => {
  const a = posts[10], t = a.publishedAt;
  const first = step(emptyState(), t, [a]);
  const edit = { ...a, text: a.text + '\nUPD: екстрені відключення скасовано', editedAt: t + minute };
  const off = step(first, t + minute, [edit]);
  assert.equal(off.emergency.regional.kind, 'cancelled');
  const b = { ...a, id: 5792, source: 'ukrenergo', publishedAt: t + 2 * minute };
  const on = step(off, b.publishedAt, [b]);
  const saved = JSON.parse(render(on)['checkpoint.json']);
  const cosmetic = { ...edit, text: edit.text + '.', editedAt: t + 3 * minute };
  checkRevision(saved, cosmetic.editedAt, [cosmetic]);
  const changed = { ...a, editedAt: t + 4 * minute, text: activeText };
  assert.equal(step(saved, changed.editedAt, [changed]).emergency.regional.kind, 'order');
});

test('review 4 — an unknown edit clock cannot authorize any transition', () => {
  const a = posts[10], t = a.publishedAt;
  const state = step(emptyState(), t, [a]);
  for (const change of [
    { text: a.text + '\nUPD: екстрені відключення скасовано' },
    { text: returnText, edited: true }, { text: returnText, editedAt: null },
    { text: returnText, editedAt: t + minute },
  ]) {
    const post = { ...a, publishedAt: t + minute, id: a.id + 1, ...change };
    assert.equal(step(state, t + 2 * minute, [post]), state);
  }
});

test('review 9 — larger same-channel ID wins the same clock in any order and across batches', () => {
  for (const source of ['dtek', 'ukrenergo']) {
    const a = { ...posts[10], source }, t = a.publishedAt;
    const b = { ...a, id: a.id + 1, text: returnText };
    const baseline = step(emptyState(), t - minute, []);
    for (const batches of [[[a, b]], [[b, a]], [[a], [b]], [[b], [a]]]) {
      const result = batches.reduce((state, batch) => step(state, t, batch), baseline);
      assert.equal(result.emergency.regional.kind, 'cancelled');
      assert.equal(result.emergency.regional[source], b.id);
    }
  }
});

test('review 3 — a batched return and restart has a new generation, repeated evidence is a no-op', () => {
  const a = posts[10], t = a.publishedAt;
  const prior = step(emptyState(), t, [a]);
  const cancel = { ...a, publishedAt: t + minute, id: a.id + 1, text: returnText };
  const again = { ...a, publishedAt: t + 2 * minute, id: a.id + 2 };
  const next = step(prior, again.publishedAt, [again, cancel]);
  assert.equal(next.emergency.regional.kind, 'order');
  assert.equal(next.emergency.regional.generation, next.generation);
  assert.equal(step(next, again.publishedAt, [cancel, again]), next);
});

test('review 1 — following exceptions and settlement lists block a broad clearance', () => {
  for (const tail of [
    ' Виняток — Бучанський район.', ' Бучанський район — виняток.',
    ' У Бучанському районі вони ще тривають.', ' Обмеження діють у Бучанському районі.',
    ' Окрім Бучанського району, де тривають екстрені відключення',
    ' За винятком окремих громад Бучанського району.',
  ]) assert.notEqual(classifyRegional(returnText + '.' + tail), 'cancelled', tail);
  for (const tail of [' у Бучанському районі (Ірпінь та Буча)', ' у Бучанській ТГ',
    ' у Бучанському районі за винятком кількох сіл', ' у Бучанському районі у двох громадах',
    ' за виключенням Бучанського району']) assert.equal(classifyRegional(returnText + tail), null, tail);
  assert.equal(classifyRegional(returnText + ' лише в Бучанському районі'), 'cancelled');
  assert.equal(classifyRegional('У Києві тривають екстрені відключення. ' + returnText), 'cancelled');
});

test('review 4 — validate private edit history and keep it out of the public projection', () => {
  const a = posts[10], state = step(emptyState(), a.publishedAt, [a]);
  assert.ok(!render(state)['v1/snapshot.json'].includes('regionalHistory'));
  for (const bad of [true, [], { dtek: { kind: 'cancelled', publishedAt: a.publishedAt } },
    { dtek: { kind: 'order', publishedAt: a.publishedAt + 1 } }, { mirror: { kind: 'order', publishedAt: 1 } }]) {
    assert.throws(() => validateCheckpoint({ ...state, regionalHistory: bad }));
  }
});

test('phase 1.5 — a delayed semantic edit survives restart without re-dating the newer order', () => {
  const a = posts[10], t = a.publishedAt;
  const prior = step(emptyState(), t, [a]);
  const clear = { ...a, text: returnText, editedAt: t + minute };
  const order = { ...a, id: 5792, source: 'ukrenergo', publishedAt: t + 2 * minute };
  const cosmetic = { ...clear, text: returnText + '.', editedAt: t + 3 * minute };
  for (const batches of [[[order], [clear]], [[clear], [order]], [[clear, order]], [[order, clear]]]) {
    let state = prior;
    for (const batch of batches) state = step(state, order.publishedAt, batch);
    const saved = JSON.parse(render(state)['checkpoint.json']);
    assert.equal(saved.emergency.regional.at, order.publishedAt);
    assert.equal(saved.emergency.regional.kind, 'order');
    checkRevision(saved, cosmetic.editedAt, [cosmetic]);
    const genuine = { ...a, editedAt: t + 4 * minute };
    assert.equal(step(saved, genuine.editedAt, [genuine]).emergency.regional.at, genuine.editedAt);
  }
});

test('phase 1.6 — narrower qualifiers, unknown update subjects and denied cancellations veto recovery', () => {
  const inputs = [
    'Київщина: екстрені відключення скасовано.\nЛише у Бучанській громаді.',
    'Київщина: тривають екстрені відключення\nUPD: Ірпінь\nЕкстрені відключення скасовано.',
    'Київщина: екстрені відключення скасовано.\nБучанський район: екстрені відключення не скасовано.',
    activeText + '\nUPD: Ворзель\nЕкстрені відключення скасовано.',
    returnText + '. Тільки у Бучанській громаді.',
  ];
  assert.deepEqual(inputs.map(classifyRegional), inputs.map(() => null));
});

test('phase 1.8 — a same-time loser cannot split an ongoing incident across batches', () => {
  const post = posts[10], t = post.publishedAt;
  const prior = step(emptyState(), t, [post]);
  const winner = { ...post, id: post.id + 2, publishedAt: t + minute };
  for (const source of ['dtek', 'ukrenergo']) {
    const loser = { ...winner, source, id: winner.id - 1, text: returnText };
    for (const batches of [[[loser], [winner]], [[winner], [loser]], [[loser, winner]], [[winner, loser]]]) {
      let state = prior;
      for (const batch of batches) state = JSON.parse(render(step(state, t + minute, batch))['checkpoint.json']);
      assert.equal(state.emergency.regional.kind, 'order');
      assert.equal(state.emergency.regional.generation, prior.emergency.regional.generation);
      assert.equal(step(state, t + minute, [loser, winner]), state);
    }
  }
});

test('phase 1.1 — bound private history and reject missing, inconsistent or corrupt evidence', () => {
  const a = posts[10], t = a.publishedAt;
  let state = step(emptyState(), t, [a]);
  for (let i = 1; i <= 150; i++) {
    state = step(state, t + i, [{ ...a, id: a.id + i, publishedAt: t + i }]);
  }
  const history = state.regionalHistory;
  assert.ok(history.reports.length <= 128);
  assert.equal(state.emergency.regional.generation, 1);
  for (const damage of [
    s => { delete s.emergency.regional; },
    s => { s.emergency.regional.dtek++; },
    s => { s.regionalHistory.reports.at(-1).at++; },
    s => { s.regionalHistory.reports.at(-1).kind = 'cancelled'; },
    s => { s.regionalHistory.reports[0].text = 'private'; },
    s => { s.regionalHistory.channels.dtek.start.generation = s.generation + 1; },
    s => { s.regionalHistory.channels.dtek.start.at = s.regionalHistory.base.at + 1; },
    s => { s.regionalHistory.channels.dtek.at = 0; },
    s => { s.regionalHistory.channels.dtek.id++; },
    s => { s.regionalHistory.channels.dtek.text = 'private'; },
    s => { s.regionalHistory.reports.reverse(); },
    s => { s.regionalHistory.reports.push(...s.regionalHistory.reports); },
  ]) {
    const corrupt = structuredClone(state);
    damage(corrupt);
    assert.throws(() => validateCheckpoint(corrupt));
  }
  const old = step(emptyState(), t, [a]);
  old.regionalHistory = { dtek: { kind: 'order', publishedAt: t } };
  validateCheckpoint(old);
  const edited = step(old, t + 1, [{ ...a, editedAt: t + 1, text: returnText }]);
  assert.equal(edited.emergency.regional.kind, 'cancelled');
  delete old.emergency.regional;
  assert.throws(() => validateCheckpoint(old));
});

test('phase 1.5 — replay cannot change the original publication clock or accept a revision of a different post', () => {
  const a = posts[10], t = a.publishedAt;
  const prior = step(emptyState(), t, [a]);
  const forged = { ...a, text: returnText, publishedAt: t - 1 };
  for (const post of [forged, { ...forged, editedAt: t + 1 }]) {
    assert.equal(step(prior, t + 1, [post]), prior);
  }
  const clear = { ...a, text: returnText, editedAt: t + 1 };
  const delayed = step(prior, t + 3, [{ ...clear, editedAt: t + 3 }]);
  const corrected = step(delayed, t + 4, [clear]);
  assert.equal(corrected.emergency.regional.at, t + 1);
  assert.equal(step(corrected, t + 5, [{ ...clear, editedAt: t + 3 }]), corrected);
});

test('phase 1.5 — folding a delayed edit into the compacted history preserves subsequent winners', () => {
  const a = posts[10], t = a.publishedAt;
  let state = step(emptyState(), t, [a]);
  state = step(state, t + 2, [{ ...a, source: 'ukrenergo', id: 5792, publishedAt: t + 2 }]);
  state = step(state, t + 3, [{ ...a, text: returnText, editedAt: t + 1 }]);
  for (let i = 4; i < 135; i++) state = step(state, t + i, [{ ...a, id: a.id + i, publishedAt: t + i }]);
  assert.equal(state.emergency.regional.kind, 'order');
  assert.equal(state.emergency.regional.generation, 2);
});

const restart = state => JSON.parse(render(state)['checkpoint.json']);

test('F1 — a trusted later revision survives an intervening delayed change and restart', () => {
  const a = posts[10], t = a.publishedAt;
  const off = { ...a, editedAt: t + minute, text: returnText };
  const on = { ...a, editedAt: t + 2 * minute };
  const initial = step(emptyState(), t, [a]);
  for (const batches of [[[on], [off]], [[off], [on]], [[on, off]], [[off, on]]]) {
    let state = initial;
    for (const batch of batches) state = restart(step(state, on.editedAt, batch));
    const report = state.emergency.regional;
    assert.equal(report.kind, 'order');
    assert.equal(report.at, on.editedAt);
    assert.ok(report.generation > initial.generation);
    assert.equal(step(state, on.editedAt, [off, on]), state);
  }
});

test('F1 — a losing cancellation keeps its meaning through a cosmetic edit', () => {
  const a = posts[10], t = a.publishedAt;
  const loser = { source: 'ukrenergo', id: 5792, publishedAt: t, text: returnText };
  const cosmetic = { ...loser, text: returnText + '\nUPD: ' + returnText, editedAt: t + minute };
  for (const batches of [[[loser, a]], [[a, loser]], [[a], [loser]], [[loser], [a]]]) {
    let state = emptyState();
    for (const batch of batches) state = restart(step(state, t, batch));
    const next = step(state, cosmetic.editedAt, [cosmetic]);
    assert.deepEqual(next.emergency.regional, state.emergency.regional);
    const change = { ...loser, text: activeText, editedAt: t + 2 * minute };
    assert.equal(step(restart(next), change.editedAt, [change]).emergency.regional.at, change.editedAt);
  }
});

test('F2 — a regional return needs a resolved Bucha qualification throughout the announcement', () => {
  const clauses = ['обмеження зберігаються', 'обмеження досі чинні', 'відключення продовжуються'];
  const inputs = clauses.flatMap(clause => [
    returnText + '. У Бучанському районі ' + clause + '.',
    'У Бучанському районі ' + clause + '. ' + returnText + '.',
    returnText + '.\nБучанський район:\n' + clause + '.',
  ]);
  assert.deepEqual(inputs.map(classifyRegional), inputs.map(() => null));
  assert.equal(classifyRegional(returnText + '. У Бучанському районі екстрені відключення скасовано.'), 'cancelled');
  assert.equal(classifyRegional('Бучанський район:\nЕкстрені відключення скасовано.'), 'cancelled');
  assert.equal(classifyRegional(returnText + '. У Броварському районі обмеження зберігаються.'), 'cancelled');
});

const historySizes = [127, 128, 129, 130, 131, 256, 400];
for (const size of historySizes) {
  test('F5 — a delayed cancellation cannot become fresh again after ' + size + ' reports', () => {
    const a = posts[10], t = a.publishedAt;
    let state = step(emptyState(), t, [a]);
    const confirmations = Array.from({ length: size - 1 }, (_, index) => ({
      ...a, source: 'ukrenergo', id: 5800 + index, publishedAt: t + 2000 + index,
    }));
    while (confirmations.length) state = step(state, t + 3000, confirmations.splice(0, 100));
    const edit = { ...a, editedAt: t + 1000, text: returnText };
    const delayed = restart(step(state, t + 4000, [edit]));
    const cosmetic = { ...edit, editedAt: t + 5000, text: returnText + '.' };
    const final = restart(step(delayed, cosmetic.editedAt, [cosmetic]));
    assert.equal(final.emergency.regional.kind, 'order');
    assert.equal(final.emergency.regional.at, state.emergency.regional.at);
    assert.equal(final.emergency.regional.generation, 2);
    assert.ok(final.regionalHistory.reports.length <= 128);
    assert.equal(step(final, t + 6000, [cosmetic, edit]), final);
    const fresh = { ...a, id: a.id + 1, publishedAt: t + 7000, text: returnText };
    assert.equal(step(final, fresh.publishedAt, [fresh]).emergency.regional.kind, 'cancelled');
  });
}

test('F5 — an unclocked legacy channel cannot certify a post behind the compacted boundary', () => {
  const a = posts[10], t = a.publishedAt;
  const other = { ...a, source: 'ukrenergo', id: 5792, publishedAt: t + 2000 };
  const state = step(emptyState(), t + 2000, [a, other]);
  state.regionalHistory = {
    base: { ...state.emergency.regional }, reports: [],
    channels: { dtek: { kind: 'order', publishedAt: t }, ukrenergo: { kind: 'order', publishedAt: other.publishedAt } },
  };
  validateCheckpoint(state);
  const edit = { ...a, editedAt: t + 1000, text: returnText };
  const delayed = restart(step(state, t + 3000, [edit]));
  const next = step(delayed, t + 4000, [{ ...edit, editedAt: t + 4000 }]);
  assert.deepEqual(next.emergency.regional, state.emergency.regional);
  assert.equal(step(next, t + 5000, [{ ...a, id: a.id + 1, text: returnText, publishedAt: t + 5000 }]).emergency.regional.kind, 'cancelled');
});

for (const join of [', однак ', ', ', ' — ', ' — проте ', ', але ', ' та ', ',\nоднак ', '\n', '; ']) {
  test('compound geographic clauses separated by ' + JSON.stringify(join), () => {
    const postpositive = 'обмеження зберігаються у Бучанському районі';
    assert.equal(classifyRegional(returnText + join + postpositive), null);
    assert.equal(classifyRegional(postpositive + join + returnText), null);
    for (const place of ['у Бучанському районі', 'Бучанський район:']) {
      for (const status of ['обмеження зберігаються', 'обмеження досі чинні', 'відключення продовжуються',
        'ситуація уточнюється', 'екстрені відключення не скасовано', 'тривають екстрені відключення']) {
        const local = place + ' ' + status;
        for (const clauses of [[returnText, local], [local, returnText]]) {
          const text = clauses.join(join) + '.';
          assert.notEqual(classifyRegional(text), 'cancelled', text);
        }
      }
      for (const local of [place + ' екстрені відключення скасовано', 'у Броварському районі обмеження зберігаються']) {
        for (const clauses of [[returnText, local], [local, returnText]]) {
          const text = clauses.join(join) + '.';
          assert.equal(classifyRegional(text), 'cancelled', text);
        }
      }
    }
  });
}

test('district lists distinguish a shared predicate from an independent restriction', () => {
  for (const restriction of [
    'у Бучанському та Броварському районах обмеження зберігаються',
    'у Бучанському районі в окремих громадах діють екстрені відключення',
    'у Бучанському районі лише у двох громадах екстрені відключення скасовано',
  ]) assert.equal(classifyRegional(returnText + ', однак ' + restriction), null, restriction);
  assert.equal(classifyRegional('Київщина: у Бучанському районі обмеження зберігаються, однак екстрені відключення скасовано.'), null);
  assert.equal(classifyRegional(returnText + ', у Броварському районі.'), null);
  assert.equal(classifyRegional('У Бучанському районі та Броварському районі екстрені відключення скасовано'), 'cancelled');
  assert.equal(classifyRegional('Бучанський район — екстрені відключення скасовано'), 'cancelled');
  assert.equal(classifyRegional('У Броварському та Бучанському районах екстрені відключення скасовано'), 'cancelled');
  assert.equal(classifyRegional(returnText + ' у Броварському районі'), null);
  assert.equal(classifyRegional(returnText + ', крім Бучанського району'), null);
});

for (const size of historySizes) {
  test('intervening cancellation selects the second confirmation across ' + size + ' reports', () => {
    const a = posts[10], t = a.publishedAt;
    const confirmations = Array.from({ length: size - 1 }, (_, i) => ({
      ...a, source: 'ukrenergo', id: 5800 + i, publishedAt: t + 2000 + 2 * i,
    }));
    const edit = { ...a, editedAt: t + 2001, text: returnText };
    const cosmetic = { ...edit, editedAt: t + 5000, text: returnText + '.' };
    const initial = step(emptyState(), t, [a]);
    for (const split of [false, true]) {
      const batch = confirmations.slice();
      let state = initial;
      if (split) state = restart(step(state, t + 2000, [batch.shift()]));
      const replacement = state.generation + 1;
      while (batch.length) state = restart(step(state, t + 3000, batch.splice(0, 100)));
      const delayed = restart(step(state, t + 4000, [edit]));
      const expected = { ...state.emergency.regional, generation: replacement };
      assert.deepEqual(delayed.emergency.regional, expected);
      const final = restart(step(delayed, cosmetic.editedAt, [cosmetic]));
      assert.deepEqual(final.emergency.regional, expected);
      assert.ok(final.regionalHistory.reports.length <= 128);
      assert.equal(step(final, t + 6000, [cosmetic, edit]), final);
    }
  });
}

test('a compacted successor must be clocked, bounded and consecutive', () => {
  const a = posts[10], t = a.publishedAt;
  let state = step(emptyState(), t, [a]);
  const confirmations = Array.from({ length: 132 }, (_, i) => ({
    ...a, source: 'ukrenergo', id: 5800 + i, publishedAt: t + 2 * (i + 1),
  }));
  for (const post of confirmations.splice(0, 3)) state = step(state, post.publishedAt, [post]);
  while (confirmations.length) state = step(state, t + 300, confirmations.splice(0, 100));
  const { start } = state.regionalHistory.channels.ukrenergo;
  assert.deepEqual(start.next, { at: t + 4, generation: 3 });
  for (const damage of [{ at: start.at }, { at: state.regionalHistory.base.at + 1 },
    { generation: 0 }, { generation: state.generation + 1 }, { extra: 1 }]) {
    const corrupt = structuredClone(state);
    Object.assign(corrupt.regionalHistory.channels.ukrenergo.start.next, damage);
    assert.throws(() => validateCheckpoint(corrupt));
  }
  const legacy = restart(state);
  delete legacy.regionalHistory.channels.ukrenergo.start.next;
  validateCheckpoint(legacy);
  // A gap in the compact prefix cannot supply a replacement generation.
  for (const [saved, offset] of [[legacy, 3], [state, 5]]) {
    const edit = { ...a, editedAt: t + offset, text: returnText };
    const delayed = restart(step(saved, t + 400, [edit]));
    const cosmetic = restart(step(delayed, t + 500, [{ ...edit, editedAt: t + 500 }]));
    assert.deepEqual(delayed.emergency.regional, saved.emergency.regional);
    assert.deepEqual(cosmetic.emergency.regional, saved.emergency.regional);
  }
});

test('a compacted DTEK confirmation still fences a losing equal-time cancellation', () => {
  const a = { ...posts[10], source: 'ukrenergo' }, t = a.publishedAt;
  let state = step(emptyState(), t, [a]);
  const confirmations = Array.from({ length: 131 }, (_, i) => ({
    ...posts[10], id: 6000 + i, publishedAt: t + 2 * (i + 1),
  }));
  while (confirmations.length) state = restart(step(state, t + 300, confirmations.splice(0, 100)));
  const edit = { ...a, editedAt: t + 4, text: returnText };
  const delayed = restart(step(state, t + 400, [edit]));
  assert.deepEqual(delayed.emergency.regional, state.emergency.regional);
  checkRevision(delayed, t + 500, [{ ...edit, editedAt: t + 500 }]);
});
