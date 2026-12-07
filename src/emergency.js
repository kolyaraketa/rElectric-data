import { boundaryResolver, isoMillis, kyivDate, nextDay } from './time.js';

const stems = {
  bila_tserkva: 'білоцерківськ', boryspil: 'бориспіль(?:сь)?к', brovary: 'броварськ',
  bucha: 'бучанськ', fastiv: 'фастівськ', obukhiv: 'обухівськ', vyshhorod: 'вишгородськ',
};
const districtWords = Object.entries(stems).map(([district, stem]) => [district, new RegExp(stem, 'u')]);
export const DISTRICTS = Object.keys(stems);
const emergency = /екстрен\p{L}*\s+(?:відключен|знеструмлен)/u;
const speculative = /уникн|запобіг|недопущ|не допуст|щоб не|можлив|можуть|ймовір|ризик|плану|у разі|якщо|скоро|згодом|(?:^|\s)буд(?:е|уть)\s|застосовуватим|скасують|запровадять|діятим/u;
const lifted = /скасован[іоа]|скасувал[аи]|відмінен[іоа]|припинен[іоа]|припинили|припинено|завершен[іоа]/u;
const current = /введен[іоа]|ввели|застосов(?:уються|ується|ують)|застосован[іоа]|діють|запроваджен[іоа]|задіян[іоа]|триває|тривають|діє/u;
const notInEffect = /не\s+(?:застосов(?:уються|ується)|діють|діє|введен[іоа]|запроваджен[іоа]|задіян[іоа])/u;
const partialNegation = /не\s+(?:всі|все|всіх|всюди|усі|усіх|усюди|повністю|скрізь|в\s+усіх|по\s+всій)|(?:лише|тільки)\s+частково/u;
const stabilization = /стабілізаційн\p{L}*\s+відключен/u;
const part = /частин|частков|окрем[іи]|деяк[іи]/u;
const rest = /(?:інши\p{L}*\s+район|решт\p{L}*\s+област)/u;
const negation = /(?:^|[^\p{L}])не\s/u;
const notYet = /(?:ще|поки(?:\s+що)?)\s+не\s/u;
const exclusion = /(?<!\p{L})(?:крім|окрім|за винятком|(за межами|поза(?: межами)?))\s+/u;
const wholeRegion = /[ув]с(?:ій|ьому|іх)\s+(?:київськ\p{L}*\s+)?(?:област|регіон|район)/u;
const excludedPart = /^частин\p{L}*\s+/u;
const cityName = /(?:^|\s)(?:в|у|для)\s+(?:вишгороді|фастові|бучі|броварах|борисполі|обухові|білій церкві)(?!\p{L})/u;
const city = /(?:^|\s)(?:міст[іоа]|сел[іоа]|селищ[ііа]|населен\p{L}*\s+пункт\p{L}*)\s/u;
const community = /громад/u;
const districtScope = /район/u;
const namesIn = text => districtWords.filter(([, pattern]) => pattern.test(text)).map(([district]) => district);
const regionalScope = /(?:^|\s)(?:(?:у|в|по|для)\s+(?:(?:[ув]с(?:ій|ьому)|[ув]сіх\s+район\p{L}*)\s+)?(?:київськ\p{L}*\s+)?(?:област\p{L}*|регіон\p{L}*)|на\s+київщин\p{L}*|київська\s+область\s*:)/u;
const unknownPlace = /(?:^|\s)(?:в|у|по|для)\s+(?!(?:дію|відповідност))/u;
const otherPlace = /\b(?:kyiv)\b|(?:міст[іоа]\s+ки[єї]в|(?:^|\s)(?:у|в|для)\s+києві(?:\s|$)|київськ\p{L}*\s+район)/u;

function timeScope(line, asOf, anchor) {
  const dates = [...line.matchAll(/(?<!\d)(\d{1,2})\.(\d{2})(?:\.(\d{4}))?(?!\d)/g)];
  const from = /(?:^|\s)з\s+(\d{1,2}):(\d\d)/u.exec(line);
  const to = /(?:^|\s)до\s+(\d{1,2}):(\d\d)/u.exec(line);
  const relative = /сьогодні|завтра/u.exec(line)?.[0];
  if (!dates.length && !from && !to && !relative) return { current: true, next: null };
  const noMatch = { current: false, next: null };
  if (dates.length > 1) return noMatch;

  let day = relative === 'завтра' ? nextDay(kyivDate(anchor)) : kyivDate(anchor);
  if (dates.length) {
    const [, d, month, year] = dates[0];
    const base = Number(day.slice(0, 4));
    const candidates = (year ? [year] : [base - 1, base, base + 1]).map(y => `${y}-${month}-${d.padStart(2, '0')}`)
      .map(date => isoMillis(date + 'T00:00:00Z')).filter(ms => ms != null);
    if (!candidates.length) return noMatch;
    candidates.sort((a, b) => Math.abs(a - anchor) - Math.abs(b - anchor));
    day = new Date(candidates[0]).toISOString().slice(0, 10);
  }

  const beginMinute = from ? +from[1] * 60 + +from[2] : 0;
  const endMinute = to ? +to[1] * 60 + +to[2] : 1439;
  const exclusive = endMinute === 1440 ? 1440 : endMinute + 1;
  if (+(from?.[2] ?? 0) > 59 || +(to?.[2] ?? 0) > 59 || beginMinute >= exclusive || exclusive > 1440) return noMatch;
  const boundary = boundaryResolver();
  const begin = boundary(day, beginMinute);
  const finish = boundary(day, exclusive);
  if (begin == null || finish == null) return noMatch;
  return { current: asOf >= begin && asOf < finish, ended: asOf >= finish, next: asOf < begin ? begin : asOf < finish ? finish : null };
}

export function classify(text, asOf, anchor = asOf) {
  const districts = Object.fromEntries(DISTRICTS.map(district => [district, 'unknown']));
  const lines = (text ?? '').normalize('NFC').toLowerCase()
    .replace(/(?<!\p{L})(?:смт|м)\.\s*/gu, 'місто ')
    .replace(/(?<!\p{L})обл\.(?=\s|$)/gu, 'області')
    .replace(/\s+(?:але|проте)\s+/gu, '; ')
    .split(/[\n;!?]+|\.(?=\s|$)/u).map(line => line.trim()).filter(Boolean);
  const evidence = [];
  let next = null;
  let ended = false;
  for (const line of lines) {
    if (city.test(line) || cityName.test(line) || otherPlace.test(line) || speculative.test(line)
      || notYet.test(line) || partialNegation.test(line)) continue;

    const exception = exclusion.exec(line);
    const tail = exception ? line.slice(exception.index + exception[0].length) : '';
    const comma = tail.indexOf(',');
    const resumed = comma >= 0 ? tail.slice(comma + 1).trim() : '';
    const regionalTail = districtScope.test(tail.slice(0, comma)) && regionalScope.exec(resumed)?.index === 0;
    const scope = exception ? line.slice(0, exception.index) + (regionalTail ? ' ' + resumed : '') : line;
    const excluded = regionalTail ? tail.slice(0, comma) : tail;
    const named = districtScope.test(scope) || community.test(scope) ? namesIn(scope) : [];
    const omitted = districtScope.test(excluded) && !community.test(excluded) ? namesIn(excluded) : [];
    if (exception && (!omitted.length || !named.length && !regionalScope.test(scope))) continue;
    // An outside location alone says nothing about district-wide coverage.
    if (exception?.[1] && !wholeRegion.test(scope)) continue;
    const remainder = excluded.replace(excludedPart, '');
    const limited = part.test(scope) || part.test(remainder) || community.test(scope);
    const local = /аварі\p{L}*\s+(?:в|у)\s+мереж|локальн\p{L}*\s+аварі|пошкоджен\p{L}*\s+енергооб|аварійн\p{L}*\s+ремонт/u.test(line);

    let state;
    if (emergency.test(line)) {
      if (notInEffect.test(line) && !negation.test(line.replace(notInEffect, ' '))
        || lifted.test(line) && !negation.test(line)) state = limited ? 'unknown' : 'normal';
      else if (current.test(line) && !local && !stabilization.test(line) && !negation.test(line)) {
        state = limited ? 'partial' : 'active';
      }
    } else if (stabilization.test(line) && current.test(line) && !negation.test(line) && !lifted.test(line) && !limited) {
      state = 'normal';
    } else if (local) {
      state = 'unknown';
    }
    if (!state) continue;

    const remaining = rest.test(scope);
    if (!exception && !named.length && !remaining && (state === 'partial' || state === 'unknown'
      || districtScope.test(scope) && !regionalScope.test(scope) || community.test(scope)
      || unknownPlace.test(scope.replace(regionalScope, ' ')))) continue;
    if (exception && !named.length && (state === 'partial' || state === 'unknown')) continue;

    const temporal = timeScope(line, asOf, anchor);
    ended ||= Boolean(temporal.ended);
    if (temporal.next != null) next = Math.min(next ?? Infinity, temporal.next);
    if (!temporal.current) continue;

    if (exception) {
      const covered = named.length ? named : DISTRICTS;
      const applies = covered.filter(district => !omitted.includes(district));
      const excepted = omitted.filter(district => covered.includes(district));
      if (applies.length) evidence.push({ state, named: applies, rest: false, local });
      const exceptedStatus = excludedPart.test(excluded) ? (omitted.length === 1 ? 'partial' : 'unknown') : 'normal';
      if (excepted.length) evidence.push({ state: state === 'active' ? exceptedStatus : 'unknown', named: excepted, rest: false });
      continue;
    }
    evidence.push({ state, named, rest: remaining, local });
  }

  const scoped = new Set(evidence.flatMap(item => item.named));
  const broad = evidence.filter(item => !item.named.length && !item.rest);
  const broadActive = broad.length && broad.every(item => item.state === 'active');
  for (const district of DISTRICTS) {
    const direct = evidence.filter(item => item.named.includes(district));
    const complement = evidence.filter(item => item.rest && scoped.size && !scoped.has(district));
    if (direct.length && direct.every(item => item.state === 'unknown' && item.local) && broadActive) {
      districts[district] = 'active';
      continue;
    }
    const states = new Set((direct.length ? direct : complement.length ? complement : broad).map(item => item.state));
    if (states.size === 1) [districts[district]] = states;
  }
  return { districts, until: next, ended };
}

const repair = /усунен[оаі]|ліквідован[оаі]|ліквідували|усунули/u;
const networkFailure = /аварі\p{L}*\s+(?:в|у|на)\s+(?:електро)?мереж|локальн\p{L}*\s+аварі|пошкоджен\p{L}*\s+енергооб|(?:усунен\p{L}*|ліквідован\p{L}*)\s+аварі/u;
const failureImpact = /знеструмлен|зникло\s+світло|відсутн\p{L}*\s+світло|спостерігаються\s+відключення|сталася\s+аварі|локальн\p{L}*\s+аварі/u;
const schedulesBack = /(?:знову|відновлено|повернулися|повертаємося|повернулись).*графік|графік.*(?:знову\s+діють|відновлено)/u;
const schedulesOn = /(?:графік\p{L}*\s+(?:відключень|знеструмлень)\s+діють|діють\s+графік\p{L}*\s+(?:відключень|знеструмлень))/u;
const schedulesOff = /графік\p{L}*(?:\s+відключень)?\s+не\s+діють/u;
const recommendation = /уникн|запобіг|просимо\s+економ|розумно\s+спожива/u;
const buchaCity = /(?:^|\s)(?:в|у)\s+(?:(?:місті|м\.)\s+)?бучі(?!\p{L})/u;
const districtAdjective = `(?:${Object.values(stems).join('|')})\\p{L}*`;
const districtList = new RegExp(`${districtAdjective}(?:(?:,\\s*|\\s+(?:та|і|й|або)\\s+)${districtAdjective})+\\s+район(ах|ів|и|ами)(?!\\p{L})`, 'giu');
const singularDistrict = { ах: 'і', ів: 'у', и: '', ами: 'ом' };
const sharedBuchaScope = /^(\s*[ув]\s+бучанському\s+районі\s+)((?:усунено|ліквідовано)\s+(?:локальну\s+)?аварію\s+[ув]\s+(?:електро)?мережі)\s+(?:та|і|й)\s+((?:за\s+(?:розпорядженням|наказом)\s+нек\s+укренерго\s+)?(?:діють|застосовуються|запроваджено|введено)\s+екстрен\p{L}*\s+відключення(?:\s+електроенергії)?)(?=[.\n;!?]|$)/gimu;

function scopeBuchaText(raw, local = false) {
  const original = raw.replace(/\s+/gu, ' ');
  const text = original.replace(districtList, (list, ending) => {
    const adjective = list.match(/бучанськ\p{L}*/iu)?.[0];
    return adjective ? `${adjective} район${singularDistrict[ending.toLowerCase()]}` : list;
  });
  if (namesIn(text.toLowerCase()).some(district => district !== 'bucha')) return '';
  return local && text !== original
    ? text.replace(/знеструмлені( частково)?(?= |[.!?]|$)/iu, (_, partial) => partial ? 'частково знеструмлено' : 'знеструмлено')
    : text;
}

function buchaText(raw, kind, status, follow) {
  const text = scopeBuchaText(raw, kind === 'local');
  if (!text || text.length > 900) {
    const place = status === 'partial' ? 'У частині Бучанського району' : 'У Бучанському районі';
    return kind === 'order' ? `${place} застосовуються екстрені відключення.`
      : `${place} є відключення через аварію в електромережі.`;
  }
  return text + (follow ? ` ${follow}` : '');
}

export function classifyBucha(text, at, anchor) {
  const clauses = (text ?? '').normalize('NFC').replace(sharedBuchaScope, '$1$2. $1$3')
    .split(/([\n;!?]+|(?<!(?<!\p{L})(?:смт|м|обл))\.(?=\s|$)|\s+(?:але|проте)\s+)/iu);
  const evidence = [];
  const named = new Set();
  let scoped = false;
  for (let i = 0; i < clauses.length; i += 2) {
    const raw = clauses[i].trim();
    const line = raw.toLowerCase().replace(/(?<!\p{L})обл\.(?=\s|$)/gu, 'області');
    if (!line || recommendation.test(line)) continue;
    if (line === 'тут графіки не діють') {
      const preceding = clauses[i - 2]?.toLowerCase() ?? '';
      if (networkFailure.test(preceding) || emergency.test(preceding)) continue;
    }
    const localFailure = networkFailure.test(line);
    const ordered = emergency.test(line);
    const suspension = schedulesOff.test(line);
    const kind = localFailure && ordered ? 'mixed' : localFailure ? 'local' : ordered ? 'order'
      : stabilization.test(line) || schedulesBack.test(line) || schedulesOn.test(line) || suspension ? 'schedules' : null;
    if (!kind) continue;

    const exception = exclusion.exec(line);
    const tail = exception ? line.slice(exception.index + exception[0].length) : '';
    const resumed = /^[^,]+,\s*((?:у|в|по|на)\s+.+)$/u.exec(tail);
    const scope = exception ? line.slice(0, exception.index) + (resumed ? ' ' + resumed[1] : '') : line;
    const omittedScope = resumed ? tail.slice(0, tail.indexOf(',')) : tail;
    const omitted = namesIn(omittedScope);
    if (/^(?:міста\s+)?бучі(?!\p{L})/u.test(omittedScope)) omitted.push('bucha');
    const districts = namesIn(scope);
    const cityScope = city.test(scope) || cityName.test(scope) || /(?:^|\s)(?:м|смт)\.\s/u.test(scope);
    const buchaPlace = districts.includes('bucha') || buchaCity.test(scope);
    const regional = regionalScope.test(scope);
    const remaining = rest.test(scope);
    const unspecifiedPlace = unknownPlace.test(scope.replace(regionalScope, ' '));
    const broad = !districts.length && !cityScope && !otherPlace.test(scope) &&
      !unspecifiedPlace && (regional || !districtScope.test(scope));
    const uncertain = !districts.length && !cityScope && (localFailure && !wholeRegion.test(scope) || regional && unspecifiedPlace);
    if (districts.length && !districtScope.test(scope) && !community.test(scope) && !cityScope
      || otherPlace.test(scope) || cityScope && !buchaPlace || !buchaPlace && !remaining && !broad && !uncertain && !districts.length
      || exception?.[1] && !wholeRegion.test(scope) || exception && !omitted.length) continue;

    const { current: applicable, next, ended } = timeScope(line, at, anchor);
    if (buchaPlace || broad || uncertain || remaining || omitted.includes('bucha')) scoped ||= next != null || !!ended;
    const limited = part.test(scope) || cityScope || community.test(scope);
    const negated = negation.test(line);
    const excluded = omitted.includes('bucha');
    let status = 'unknown';
    if (applicable && !uncertain && !speculative.test(line) && !notYet.test(line) && !partialNegation.test(line)) {
      if (kind === 'order') {
        if (!limited && (notInEffect.test(line) && !negation.test(line.replace(notInEffect, ' ')) || lifted.test(line) && !negated)) status = 'normal';
        else if (current.test(line) && !negated) status = limited ? 'partial' : 'active';
        if (excluded && status === 'active') {
          status = excludedPart.test(omittedScope) || community.test(omittedScope) || city.test(omittedScope)
            || !districtScope.test(omittedScope) ? 'partial' : 'normal';
        } else if (excluded) status = 'unknown';
      } else if (kind === 'local' && !negated && !excluded && (buchaPlace || wholeRegion.test(scope))) {
        if (repair.test(line)) status = limited ? 'unknown' : 'normal';
        else if (failureImpact.test(line)) status = limited ? 'partial' : 'active';
      } else if (kind === 'schedules' && !negated && !limited && !excluded && !lifted.test(line)
        && (current.test(line) || schedulesBack.test(line))) status = 'normal';
    }
    if ((kind === 'order' || kind === 'local') && (status === 'active' || status === 'partial')) {
      districts.forEach(district => named.add(district));
      if (buchaPlace) named.add('bucha');
    }
    const follow = clauses[i + 2]?.trim();
    const punctuation = /^[.!?]+$/u.test(clauses[i + 1]) ? clauses[i + 1] : '.';
    const relevantFollow = /^тут графіки не діють$/iu.test(follow) ? follow + '.' : '';
    const rawException = exclusion.exec(raw.toLowerCase());
    const announcement = rawException && !excluded && !resumed && broad
      ? raw.slice(0, rawException.index).replace(/[,\s]+$/u, '') : raw;
    evidence.push({ kind, status, next, buchaPlace, broad: broad || uncertain, remaining,
      outsideWindow: !applicable && (next != null || ended),
      excluded: excluded && kind === 'order' && (buchaPlace || regional),
      suspension: suspension && applicable,
      stabilization: kind === 'schedules' && stabilization.test(line) && !schedulesBack.test(line),
      raw: excluded && broad && status === 'partial' ? '' : announcement + punctuation, follow: relevantFollow });
  }
  const applicable = evidence.filter(item => item.buchaPlace || item.excluded || item.broad
    || item.remaining && named.size > 0 && !named.has('bucha'));
  const pick = kind => {
    const items = applicable.filter(item => item.kind === kind && !item.outsideWindow);
    const result = new Set(items.map(item => item.status));
    if (result.size !== 1) return null;
    const [item] = items;
    if (item.status === 'unknown') return null;
    const until = Math.min(...items.map(({ next }) => next ?? Infinity));
    return { state: item.status, until,
      ...(item.status !== 'normal' && { text: buchaText(item.raw, kind, item.status, item.follow) }) };
  };
  const order = pick('order'), local = pick('local');
  const blocked = applicable.some(item => item.suspension || item.kind === 'mixed'
    || item.kind === 'order' && !order || item.kind === 'local' && !local);
  const schedules = !blocked && (!order || order.state === 'normal') && (!local || local.state === 'normal') ? pick('schedules') : null;
  const context = [...new Set(applicable.filter(item => item.stabilization && item.status === 'normal')
    .map(item => scopeBuchaText(item.raw)).filter(Boolean))].join('\n');
  return { order: order ?? schedules, local: local ?? schedules, repaired: local?.state === 'normal', blocked, scoped, context };
}
