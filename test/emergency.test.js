import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { classify, DISTRICTS } from '../src/emergency.js';

const fixture = JSON.parse(readFileSync(new URL('fixtures/attention.json', import.meta.url)));
for (const row of fixture) {
  test(`historical attention ${row.hash.slice(0, 12)}`, () => {
    assert.equal(createHash('sha256').update(row.text).digest('hex'), row.hash);
    assert.deepEqual(Object.values(classify(row.text, Date.parse(row.at)).districts), row.expected);
  });
}
const now = Date.parse('2026-12-03T08:00:00Z');
const get = text => classify(text, now).districts;
const all = state => Object.fromEntries(DISTRICTS.map(district => [district, state]));

test('requires affirmative current evidence and never turns missing text into normal', () => {
  for (const text of [null, 'Просимо уникнути екстрених відключень.',
    'Можливі екстрені відключення в області.', 'В області екстрені відключення не скасовані.',
    'У Вишгороді введені екстрені відключення.',
    'Введення екстрених відключень не планується.', 'Графіки відключень не діють.',
    '02.12 діють стабілізаційні відключення.', '04.12 діють стабілізаційні відключення.',
    '03.12 з 12:00 до 23:59 діють стабілізаційні відключення.']) {
    assert.deepEqual(get(text), all('unknown'));
  }
  assert.deepEqual(get('В області скасовано екстрені відключення.'), all('normal'));
  assert.deepEqual(get('Екстрені відключення не застосовуються.'), all('normal'));
});

test('honors district-only evidence, exceptions, and unrelated local failures', () => {
  assert.deepEqual(get('В Бучанському районі застосовуються екстрені відключення.'), {
    ...all('unknown'), bucha: 'active',
  });
  assert.deepEqual(get('У Київській області застосовуються екстрені відключення, крім Бучанського району.'), {
    ...all('active'), bucha: 'normal',
  });
  assert.deepEqual(get('У Києві діють екстрені відключення. В Київській області діють стабілізаційні відключення.'), all('normal'));
  assert.deepEqual(get('По всій області введено екстрені відключення. Через локальну аварію знеструмлено частину Бучанського району.'), all('active'));
  assert.deepEqual(get('В Бучанському районі не застосовуються екстрені відключення; у Фастівському районі застосовуються екстрені відключення.'), {
    ...all('unknown'), bucha: 'normal', fastiv: 'active',
  });
  assert.deepEqual(get('Екстрені відключення застосовуються в Бучанському та Бородянському районах.'), {
    ...all('unknown'), bucha: 'active',
  });
  assert.deepEqual(get('У Бучанській громаді застосовуються екстрені відключення.'), {
    ...all('unknown'), bucha: 'partial',
  });
  assert.deepEqual(get('У частині Київської області введено екстрені відключення.'), all('unknown'));
});

test('ends dated evidence at its stated minute, using the Kyiv calendar', () => {
  const result = classify('03.12 з 06:00 до 23:59 діють стабілізаційні відключення.', now);
  assert.equal(result.until, Date.parse('2026-12-03T22:00:00Z'));
});

test('a city inside the oblast is not a district or a regional scope', () => {
  for (const text of [
    'У місті Вишгород Київської області запроваджено екстрені відключення електроенергії.',
    'Екстрені відключення запроваджено у м. Вишгород Київської обл.',
    'У місті Вишгород Вишгородського району запроваджено екстрені відключення.',
    'У Вишгороді Київської області запроваджено екстрені відключення.',
    'У Київській області, у Вишгороді діють екстрені відключення.',
  ]) assert.deepEqual(get(text), all('unknown'), text);
});

test('future negative wording does not establish a present emergency state', () => {
  for (const text of [
    'У Бучанському районі екстрені відключення не застосовуватимуться.',
    'Не будуть застосовуватися екстрені відключення у Бучанському районі.',
    'У Бучанському районі застосовуватимуться екстрені відключення.',
    'У Бучанському районі екстрені відключення скасують.',
  ]) assert.deepEqual(get(text), all('unknown'), text);
});

test('partial or negated cancellation cannot clear the district', () => {
  for (const text of [
    'У Бучанському районі скасовано не всі екстрені відключення.',
    'Не всі екстрені відключення у Бучанському районі скасовано.',
    'Екстрені відключення у Бучанському районі скасовано лише частково.',
    'У Бучанському районі скасовано тільки деякі екстрені відключення.',
    'У Бучанському районі екстрені відключення досі не були скасовані.',
  ]) assert.deepEqual(get(text), all('unknown'), text);
});

test('limits a regional exception to explicitly named districts', () => {
  assert.deepEqual(get('У Київській області введено екстрені відключення, крім міста Вишгорода Вишгородського району.'), all('unknown'));
  assert.deepEqual(get('У Бучанському та Фастівському районах застосовуються екстрені відключення, крім Бучанського району.'), {
    ...all('unknown'), fastiv: 'active', bucha: 'normal',
  });
  assert.deepEqual(get('В області введено екстрені відключення. В області діють стабілізаційні відключення.'), all('unknown'));
});

test('an outside-only location does not assign emergency outages to the named district', () => {
  for (const text of [
    'Екстрені відключення діють за межами Бучанського району.',
    'Поза межами Бучанського району застосовуються екстрені відключення.',
    'У Київській області діють екстрені відключення за межами Бучанського району.',
    'Діють екстрені відключення,поза межами Бучанського району.',
  ]) assert.deepEqual(get(text), all('unknown'), text);
  for (const text of [
    'У Київській області діють екстрені відключення за винятком Бучанського району.',
    'У всій Київській області екстрені відключення діють лише за межами Бучанського району.',
  ]) assert.deepEqual(get(text), { ...all('active'), bucha: 'normal' }, text);
  assert.deepEqual(get('Поза межами Бучанського району діють екстрені відключення. У Фастівському районі діють екстрені відключення.'),
    { ...all('unknown'), fastiv: 'active' });
});

test('stabilization outages not yet introduced do not establish normal operation', () => {
  for (const text of [
    'У Бучанському районі стабілізаційні відключення ще не були введені.',
    'Стабілізаційні відключення поки що не запроваджено у Бучанському районі.',
    'У Бучанському районі ще не діють стабілізаційні відключення.',
  ]) assert.deepEqual(get(text), all('unknown'), text);
});

test('a regional order excepting part of Bucha leaves Bucha partial and the other districts active', () => {
  for (const text of [
    'У Київській області запроваджено екстрені відключення, крім частини Бучанського району.',
    'У всій Київській області, за винятком частини Бучанського району, діють екстрені відключення.',
    'За винятком частини Бучанського району, у всій області діють екстрені відключення.',
  ]) assert.deepEqual(get(text), { ...all('active'), bucha: 'partial' }, text);
});
