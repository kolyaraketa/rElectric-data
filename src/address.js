import { boundaryResolver } from './time.js';

const WINDOW = 15 * 60_000;
const active = kind => kind === 'local' || kind === 'order';

function kyivMinute(value) {
  const parts = typeof value === 'string' && /^(\d\d):(\d\d) (\d\d)\.(\d\d)\.(20\d\d)$/.exec(value);
  if (!parts) return null;
  const [, h, m, d, month, y] = parts;
  const day = [y, month, d].join('-');
  if (+h > 23 || +m > 59 || !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) return null;
  return boundaryResolver()(day, +h * 60 + +m);
}

function classify(record, updated) {
  if (!record || !['sub_type', 'type', 'start_date', 'end_date'].every(key => typeof record[key] === 'string')) return null;
  const groups = record.sub_type_reason;
  if (groups !== null && (!Array.isArray(groups) || groups.length > 2 || new Set(groups).size !== groups.length
    || !groups.every(group => group === 'GPV1.2' || group === 'GPV6.2'))) return null;
  if (groups?.length && !groups.includes('GPV6.2')) return 'other';
  if (!record.sub_type && !record.type && !record.start_date && !record.end_date && groups?.includes('GPV6.2')) return 'normal';
  const started = kyivMinute(record.start_date);
  if (started == null || started > updated) return null;
  const label = record.sub_type.normalize('NFC').trim().toLowerCase().replace(/\s+/gu, ' ').replace(/\.$/, '');
  if (/^екстренн?і відключення(?: \(аварійне без застосування графіку погодинних відключень\))?$/.test(label)) return 'order';
  if (label === 'аварійні ремонтні роботи') return 'local';
  if (/^стабілізаційне відключення(?: \(згідно графіку погодинних відключень\))?$/.test(label)) return groups?.includes('GPV6.2') ? 'stabilization' : null;
  return 'unsupported';
}

// Only the exact building selected inside the page reaches this boundary.
export function addressObservation(body, now, diagnostic = {}) {
  diagnostic.status = 'invalid_response';
  // showUserGroup controls the schedule label. The selected record determines GPV scope.
  if (body?.result === false || body?.showCurOutageParam === false) diagnostic.status = 'unavailable';
  if (body?.result !== true || body.showCurOutageParam !== true || typeof body.showUserGroup !== 'boolean') return null;
  const updated = kyivMinute(body.updateTimestamp);
  if (updated == null || updated > now) return null;
  diagnostic.ageMs = now - updated;
  if (now - updated >= WINDOW) {
    diagnostic.status = 'stale';
    return null;
  }
  const records = Array.isArray(body.selected) ? body.selected : [body.selected];
  if (!records.length || records.length > 2) return null;
  const kinds = new Set(records.map(record => classify(record, updated)));
  kinds.delete('other');
  if (kinds.has(null)) return null;
  const conflicting = ['normal', 'local', 'order'].filter(kind => kinds.has(kind)).length > 1;
  if (!kinds.size || kinds.has('unsupported') || conflicting) {
    diagnostic.status = 'unsupported';
    return null;
  }
  diagnostic.status = 'ok';
  const kind = ['order', 'local', 'stabilization', 'normal'].find(value => kinds.has(value));
  return [kind, updated, now].join(',');
}

export function validAddress(value, generation, published) {
  if (value === undefined) return true;
  return value && Object.keys(value).length === 5 && ['normal', 'order', 'local', 'repaired', 'cancelled', 'schedules'].includes(value.kind)
    && Number.isSafeInteger(value.generation) && value.generation > 0 && value.generation <= generation
    && Number.isSafeInteger(value.at) && value.at >= 0 && value.at <= published
    && Number.isSafeInteger(value.updated) && value.updated >= 0 && value.updated <= published
    && value.updated > value.at - WINDOW && typeof value.supported === 'boolean';
}

// Actions can withhold an entire job output when a decimal timestamp matches a secret mask.
const CLOCK_DIGITS = 'ABCDEFGHIJ';

function observationFields(input) {
  return typeof input === 'string' && input.length <= 41 && /^(normal|stabilization|local|order),(\d{13}),(\d{13})$/.exec(input);
}

export function jobObservation(sample) {
  if (!observationFields(sample)) return null;
  return sample.replace(/\d/g, digit => CLOCK_DIGITS[digit]);
}

function readObservation(input, now, diagnostic) {
  if (typeof input === 'string' && input.length <= 41 && /^[a-z]+,[A-J]{13},[A-J]{13}$/.test(input)) {
    input = input.replace(/[A-J]/g, digit => CLOCK_DIGITS.indexOf(digit));
  }
  diagnostic.status = input == null || input === '' ? 'missing_transfer' : 'invalid_transfer';
  const match = observationFields(input);
  if (!match) return null;
  const [, category, stamp, received] = match;
  const updated = Number(stamp), at = Number(received);
  if (!(updated % 60_000 === 0 && updated <= at && at <= now)) return null;
  diagnostic.ageMs = now - updated;
  if (now - updated >= WINDOW) {
    diagnostic.status = 'stale';
    return null;
  }
  diagnostic.status = 'deferred';
  return { category, updated, at };
}

function nextAddress(prior, observation, generation, now, diagnostic) {
  if (observation) {
    const { category, updated, at } = observation;
    const kind = active(category) ? category : 'normal';
    const current = active(prior?.kind) ? prior.kind : 'normal';
    diagnostic.status = 'rejected';
    if (at >= (prior?.at ?? 0)
      && (!prior || updated > prior.updated || updated === prior.updated && current === kind)) {
      diagnostic.status = 'ok';
      if (!prior || current !== kind) {
        let transition = kind;
        if (kind === 'normal' && current === 'order') transition = 'cancelled';
        if (kind === 'normal' && current === 'local') transition = category === 'stabilization' ? 'schedules' : 'repaired';
        return { kind: transition, generation, at, updated, supported: true };
      }
      return { ...prior, updated, supported: true };
    }
  }
  // Withdraw current eligibility on loss of evidence without closing the episode.
  return prior && prior.kind !== 'normal' && now < prior.at + WINDOW ? { ...prior, supported: false } : prior;
}

export function withAddress(previous, result, input, now, watermark, diagnostic = {}) {
  const observation = readObservation(input, now, diagnostic);
  if (!result.state.emergency) return result;
  const saved = previous.emergency?.address;
  // Piggyback first adoption on ordinary publication so denied ref creation cannot churn images.
  if (!saved && !result.changed) return result;
  const suspended = typeof previous.addressClock === 'string';
  const prior = watermark > saved?.updated ? { ...saved, updated: watermark } : saved;
  // An unavailable clock requires a durable gap boundary, even after notice expiry.
  const gap = watermark === null;
  const address = gap ? saved && { ...saved, supported: false } : nextAddress(prior, observation, previous.generation + 1, now, diagnostic);
  // A restored clock cannot certify observations made during a gap.
  if (suspended && !gap && (!address?.supported || address.updated <= Date.parse(previous.publishedAt))) {
    if (observation) diagnostic.status = 'rejected';
    if (!saved || !result.changed) return result;
    return { ...result, state: { ...result.state, emergency: { ...result.state.emergency, address: saved } } };
  }
  if (!address) return result;
  if (!result.changed && !gap && prior?.kind === address.kind && prior.supported === address.supported) {
    if (address.updated === prior.updated) return result;
    // A legacy checkpoint must adopt the guarded clock through a full publication first.
    if (previous.addressClock) return { ...result, clockUpdate: address.updated };
  }
  const state = { ...result.state, addressClock: true, emergency: { ...result.state.emergency, address } };
  if (!result.changed) {
    delete state.imageSet;
    state.generation++;
    state.publishedAt = new Date(Math.max(now, Date.parse(previous.publishedAt))).toISOString();
  }
  return { ...result, state, changed: true };
}
