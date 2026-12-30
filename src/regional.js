/* Geographic and return-to-schedule patterns adapted from
 * https://github.com/XOTT69/dtek/blob/main/src/emergency.mjs
MIT License

Copyright (c) 2026 XOTT69

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
*/

import { isDeepStrictEqual } from 'node:util';

const WINDOW = 15 * 60_000;
const district = /бучанськ\p{L}*/u;
const oblast = /київщин|київськ\p{L}*(?:,\s*\p{L}+)*(?:\s+(?:та|і)\s+\p{L}+)?\s+област|ки[їє]в(?:і)?\s+(?:та|і)\s+област/u;
const exclusion = /крім|винят(?:ок|к)|виключенням|не стосу|не поширю|не торкн|за виключення/u;
const localException = /(?:буч[аіуею]|ірп[іе]н\p{L}*|гостомел\p{L}*|ворзел\p{L}*)(?!\p{L})/u;
const qualifiedReturn = /(?:^|[^\p{L}])(?:не|ні)(?!\p{L})|через /u;
const timedReturn = /(?:^|[^\p{L}])(?:буде|будуть|згодом|пізніше|невдовзі|незабаром|завтра|опівночі|після|починаючи|зранку|увечері|ввечері|за умови|якщо|коли|орієнтовно)(?!\p{L})|через (?:\d|пів|(?:\p{L}+ )?(?:годин|хвилин|дн))|(?:^|[^\p{L}])(?:з|із|від|до|о|об|на) (?:\d|ранку|вечора|завтрашнього|наступн)|\d{1,2}:\d{2}/u;
const partial = /частин|частков|деяки|окреми|не (?:у|на|по) всій/u;
const limited = /район|громад|населених пункт|місті|міста|селах|селищ/u;
const narrower = /громад|населених пункт|мікрорайон|квартал|селищ|селах|вулиц|(?:^| )(?:тг|отг|смт|село|місто)(?: |$)|район\p{L}* \(/u;
const districtHeading = /^(?:(?:у|в|на) )?бучанськ\p{L}* район\p{L}*:?$/u;
const continuation = /^(?:наразі )?(?:(?:скасовано |припинено |діють |тривають |продовжують діяти )?(?:екстрені|аварійні) відключення|повертаємо(?:сь|ся) до графіків)/u;
const namesPlace = /київ|києв|столиц|област|район|громад|щин[аіу]|одес|львів|харків|дніпр/u;

const heading = /^[^\p{L}]*(?:(?:у|в|на) )?(?:київ|києв|столиц|\p{L}*щин|\p{L}+ (?:област|район|громад))/u;
const named = line => namesPlace.test(line.replace(/(?:у|в) області /gu, ''));

function applicable(line, inherit = false) {
  if (exclusion.test(line) || partial.test(line) || narrower.test(line) || /для |столиц/u.test(line)) return false;
  const scope = line.replace(/станом на (?:вечір|ранок)/gu, '').trim();
  // A narrower place in the status overrides a regional heading.
  for (const [, name] of scope.matchAll(/(?:^| )(?:у|в|на) (\p{L}+)/gu)) {
    if (name === 'києві' && /києві(?:,| (?:і|та)) київськ|києві (?:та|і) області/u.test(scope)) continue;
    if (!/^(?:київщин|київськ|област|всій|усій|бучанськ|білоцерківськ|бориспільськ|броварськ|вишгородськ|обухівськ|фастівськ)/u.test(name)) return false;
  }
  if (district.test(scope) && /район/u.test(scope)) return true;
  if (limited.test(scope) || /лише|тільки/u.test(scope)) return false;
  if (oblast.test(scope)) return true;
  if (named(scope)) return false;
  return inherit && (/(?:у|в) області /u.test(scope) || continuation.test(scope));
}

const updateMarker = /(?:upd|оновлено|оновлення)\s*[:.]/iu;
const activation = /(?:застосован[оі]|запроваджен[оі]|введен[оі]|тривають|діють|продовжують діяти|застосовуються) (?:екстрені|аварійні) відключення|(?:екстрені|аварійні) відключення (?:тривають|діють|застосовуються|запроваджено|введено)/u;
const cancellation = /(?:екстрені|аварійні) відключення (?:скасован[оі]|припинен[оі]|завершен[оі])|(?:скасовано|припинено) (?:екстрені|аварійні) відключення/u;
const schedules = /повер(?:таємось|таємося|нулись|нулися) до (?:планових |стабілізаційних )?графіків|(?:застосовано|відновлено) (?:погодинні |стабілізаційні )?графіки відключень/u;
const uncertain = /завтра|на \d|за умови|коли |неможливо|наступн\p{L}* день|вчора|учора|можливі|якщо|планує|очікує|будуть|можуть|не (?:скасован|діють|повер|віднов|застос|введен|запроваджен)|\?/u;

// Keep lists with a shared predicate intact. A separate district clause
// needs its own status, including when the place follows the predicate.
const districtList = /^(?:(?:у|в|на) )?\p{L}+(?:(?:, *| (?:та|і|й) )\p{L}+)* район\p{L}*:?$/u;
const districtClause = text => /район/u.test(text) && !districtList.test(text.trim());
const hasStatus = text => activation.test(text) || cancellation.test(text) || schedules.test(text);
const geographicBreak = /[,–—]| (?:однак|але|проте|а|та|і|й) /gu;
function geographicClauses(sentence) {
  if (!/район/u.test(sentence)) return [sentence];
  const clauses = [];
  let start = 0;
  for (const { index, 0: separator } of sentence.matchAll(geographicBreak)) {
    const left = sentence.slice(start, index);
    const right = sentence.slice(index + separator.length);
    if (districtClause(left) && hasStatus(right) || hasStatus(left) && districtClause(right)) {
      clauses.push(left);
      start = index + separator.length;
    }
  }
  return [...clauses, sentence.slice(start)];
}

function sentences(body) {
  return body.split(/[.!▪;\n]+| (?=нагадаємо,|де подивитись графіки)/u)
    .flatMap(geographicClauses).map(line => line.trim()).filter(Boolean);
}

export function classifyRegional(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > 4096) return null;
  const sections = text.toLowerCase().replace(/[^\S\n]+/gu, ' ').split(updateMarker).map(sentences);
  // An unscoped edit may inherit a single unambiguous subject, as in DTEK #4685.
  let inherit = false;
  let result = null;
  for (const section of sections) {
    result = null;
    let subject;
    let unresolved = false;
    let districtPending = false;
    for (const line of section) {
      const active = activation.test(line);
      const clear = cancellation.test(line) || schedules.test(line);
      // A qualification may precede the broad claim or follow it in a separate clause.
      if (exclusion.test(line) || localException.test(line) || clear && qualifiedReturn.test(line)) unresolved = true;
      // Effective times can sit above or below the status, within the same geographic section.
      if (timedReturn.test(line) && (named(line) ? applicable(line) : inherit || subject === undefined)) unresolved = true;
      // A district clause needs its own affirmative resolution, even before a broad return.
      if (districtPending && !clear) unresolved = true;
      districtPending = districtHeading.test(line);
      if (district.test(line) && !districtPending && !active && !clear) unresolved = true;
      // A qualification on its own line can narrow the preceding statement.
      if (exclusion.test(line) || !active && !clear && (partial.test(line) || narrower.test(line)
        || /лише|тільки/u.test(line) || district.test(line) && uncertain.test(line))) {
        inherit = false;
        result = null;
        subject = false;
        continue;
      }
      if (named(line) && (active || clear || line.includes(':') || heading.test(line))) {
        inherit = applicable(line);
        subject = inherit && subject !== false;
      } else if (!active && !clear && (subject === undefined || line.endsWith(':'))) {
        // An unknown update heading cannot borrow the original post's geography.
        inherit = false;
        subject = false;
      }
      if (!active && !clear) continue;
      if (!applicable(line, inherit)) {
        if (district.test(line)) unresolved = true;
        continue;
      }
      if (active === clear || uncertain.test(line) || /, (?:а|але|проте) (?:у|в|на) /u.test(line)) return null;
      const kind = active ? 'order' : 'cancelled';
      if (result && result !== kind) return null;
      result = kind;
    }
    if (result === 'cancelled' && (unresolved || districtPending)) result = null;
    inherit = inherit && subject !== false && !unresolved;
  }
  return result;
}

const HISTORY_LIMIT = 128;
const sources = ['dtek', 'ukrenergo'];
const kinds = ['order', 'cancelled'];
const count = n => Number.isSafeInteger(n) && n >= 0;
export function validRegional(value, generation, published) {
  if (value === undefined) return true;
  return !!value && Object.keys(value).length === 6 && count(value.generation)
    && value.generation > 0 && value.generation <= generation && count(value.at) && value.at <= published
    && count(value.dtek) && count(value.ukrenergo)
    && (value.kind === 'unknown' ? value.source === null && !value.at && !value.dtek && !value.ukrenergo
      : kinds.includes(value.kind) && sources.includes(value.source)
        && value[value.source] > 0 && value.at > 0);
}

function validStart(start, until, generation) {
  if (start === null) return true;
  const point = p => p && count(p.at) && p.at > 0 && p.at <= until
    && count(p.generation) && p.generation > 0 && p.generation <= generation;
  if (!point(start)) return false;
  const { next } = start;
  return next === undefined ? Object.keys(start).length === 2
    : Object.keys(start).length === 3 && point(next) && Object.keys(next).length === 2 && next.at > start.at;
}

function validChannels(channels, regional, published, generation) {
  return !!channels && typeof channels === 'object' && !Array.isArray(channels) && !!channels[regional?.source]
    && Object.entries(channels).every(([source, entry]) => {
      if (!sources.includes(source) || !entry || !kinds.includes(entry.kind)
        || !count(entry.publishedAt) || !entry.publishedAt || entry.publishedAt > regional.at
        || source === regional.source && entry.kind !== regional.kind) return false;
      // Older checkpoints only stored the meaning and original publication clock.
      if (Object.keys(entry).length === 2) return regional[source] > 0;
      const { start } = entry;
      return Object.keys(entry).length === 5 && count(entry.id) && entry.id > 0 && entry.id >= regional[source]
        && count(entry.at) && entry.at >= entry.publishedAt && entry.at <= published
        && validStart(start, Math.min(entry.at, regional.at), generation)
        && (source !== regional.source || entry.id === regional[source] && entry.at >= regional.at && start !== null);
    });
}

const providerOrder = (a, b) => a.at - b.at || (a.source === b.source ? b.id - a.id : a.source === 'dtek' ? -1 : 1);

function applyReport(current, channels, report) {
  const { source, id, at, kind, publishedAt, generation } = report;
  const prior = channels[source];
  const known = prior?.id ?? current[source];
  if (id < known || at <= prior?.at) return;
  if (id === known) {
    if (at === publishedAt || prior?.publishedAt !== publishedAt) return;
    // Before the compacted boundary only a clocked anchor can establish revision order.
    if (at < current.at && !prior.at) return;
  } else if (at < current.at || at !== publishedAt && (publishedAt < current.at || report.update === false)) return;

  // A cosmetic revision can become a transition if an intervening edit arrives later.
  // Losing a clock tie also leaves the message's own meaning intact.
  const same = current.source === source && current.kind === kind;
  const start = same ? prior?.start ?? { at: current.at, generation: current.generation } : null;
  channels[source] = { id, at, kind, publishedAt, start };
  if (id === known && prior.kind === kind) return current;
  if (at <= current.at) {
    // Keep the revision meaning even when a gap prevents proving the next incident.
    const first = channels[current.source]?.start;
    const successor = at < first?.at ? first : at > first?.at ? first.next : null;
    return kind !== current.kind && at < successor?.at ? { ...current, generation: successor.generation } : current;
  }
  if (!start) channels[source].start = { at, generation };
  else if (start.at === current.at) {
    // Only adjacent confirmations prove a gap without a competing clock tie.
    channels[source].start = { ...start, next: { at, generation } };
  }
  return { ...current, kind, generation: current.kind === kind ? current.generation : generation, source, at, [source]: id };
}

function replay(history) {
  const channels = { ...history.channels };
  let current = history.base;
  for (const report of history.reports) {
    current = applyReport(current, channels, report);
    if (!current) throw new Error('Inconsistent regional history');
  }
  return current;
}

export function validRegionalHistory(history, regional, generation, published) {
  if (history === undefined) return true;
  if (!history?.base) return validChannels(history, regional, published, generation);
  const { base, channels, reports } = history;
  if (Object.keys(history).length !== 3 || !validRegional(base, generation, published)
    || !(channels === null || validChannels(channels, base, published, generation))
    || !Array.isArray(reports) || reports.length > HISTORY_LIMIT
    || reports.some((r, i) => !r || i > 0 && providerOrder(reports[i - 1], r) >= 0
      || Object.keys(r).length !== 6 || !sources.includes(r.source) || !kinds.includes(r.kind)
      || !count(r.id) || !r.id || !count(r.at) || r.at > published || !count(r.publishedAt) || !r.publishedAt
      || r.publishedAt > r.at || !count(r.generation) || r.generation < 1 || r.generation > generation)) return false;
  const expected = replay(history);
  // da4404d rebuilds emergency on district changes but retains checkpoint-only fields.
  if (regional === undefined) return base.generation < generation && reports.every(r => r.generation < generation);
  return isDeepStrictEqual(expected, regional);
}

// Only a trusted adapter may supply a batch. Undefined means no observation.
export function nextRegional(previous, batch, generation, now, history = {}) {
  const saved = previous ?? (history.base && replay(history));
  if (!Array.isArray(batch) || batch.length > 100) return saved;
  const base = history.base ?? saved ?? { kind: 'unknown', generation, at: 0, source: null, dtek: 0, ukrenergo: 0 };
  const channels = history.base ? history.channels : Object.keys(history).length ? { ...history } : null;
  const prior = history.reports ?? [];
  const reports = [...prior];
  for (const post of batch) {
    const { source, id, publishedAt, editedAt, text } = post ?? {};
    const update = typeof text === 'string' && text.length <= 4096 && updateMarker.test(text);
    const edit = editedAt !== undefined || post?.edited === true || update;
    const at = edit ? editedAt : publishedAt;
    if (!sources.includes(source) || !count(id) || !id || !count(publishedAt) || !publishedAt
      || !count(at) || edit && at <= publishedAt || at > now || now - at >= WINDOW) continue;
    const known = prior.findLast(r => r.source === source) ?? channels?.[source];
    const latest = known?.id ?? saved?.[source] ?? 0;
    // A legacy anchor has no revision clock unless its channel owns the base projection.
    if (id === latest && !known?.at && source !== base.source) continue;
    if (id < latest || id > latest && publishedAt < saved?.at
      || id === latest && (!edit || known?.publishedAt !== publishedAt)) continue;
    const kind = classifyRegional(text);
    if (kind) reports.push({ source, id, at, kind, publishedAt, generation, update });
  }
  reports.sort(providerOrder);
  const meanings = { ...channels };
  const accepted = [];
  let current = base;
  for (const report of reports) {
    const next = applyReport(current, meanings, report);
    if (!next) continue;
    if (report.update !== undefined) delete report.update;
    accepted.push(report);
    current = next;
  }
  // Only an explicit empty baseline can opt in without an applicable report.
  if (!saved && batch.length && !accepted.length) return;
  if (saved && accepted.length === prior.length && accepted.every((r, i) => r === prior[i])) return saved;
  if (!history.base) for (const key of Object.keys(history)) delete history[key];
  Object.assign(history, { base, channels, reports: accepted });
  // Publication generations need not increase in provider order after a delayed edit.
  while (accepted.length > HISTORY_LIMIT) {
    history.base = applyReport(history.base, history.channels ??= {}, accepted.shift());
  }
  // advance uses reference identity to persist changes to checkpoint-only evidence.
  return current === saved ? { ...current } : current;
}
