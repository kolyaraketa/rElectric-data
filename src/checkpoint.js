import { isDeepStrictEqual } from 'node:util';
import { validBuchaCheckpoint } from './bucha.js';
import { validRegional, validRegionalHistory } from './regional.js';
import { validAddress } from './address.js';
import { DISTRICTS } from './emergency.js';
import { GROUPS, hash, validScheduleUpdate } from './schedule.js';
import { slotsFor } from './schedule-chart.js';
import { IMAGE_GROUP, hasImageChecksum, imageDay, imageDaysFromHistory, imageEntries, retainedImagePrior, validDeliveryInputs, validImageInputs } from './schedule-images.js';
import { REGION, EVENT_LIMIT, ANCHOR_LIMIT, digest, eventDigest, oid, streamIdValid } from './state.js';
import { isoMillis, kyivDate, nextDay } from './time.js';

const nonnegative = value => Number.isSafeInteger(value) && value >= 0;
const positive = value => nonnegative(value) && value > 0;
const states = new Set(['unknown', 'active', 'partial', 'normal']);
const validDistricts = value => value != null && Object.keys(value).length === DISTRICTS.length
  && DISTRICTS.every(district => states.has(value[district]));
const operationalHash = value => hash(JSON.stringify(DISTRICTS.map(district => value[district])));
const validSource = source => oid(source?.revision) && oid(source.blob) && isoMillis(source.observedAt) != null;
const statuses = new Set(['available', 'ambiguous', 'expired', 'missing', 'invalid', 'failed']);
const day = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && isoMillis(value + 'T00:00:00Z') != null;

function validEvent(event) {
  if (!event || !positive(event.id) || !oid(event.revision) || isoMillis(event.at) == null
    || !digest(event.hash) || !digest(event.payload) || !digest(event.digest)) return false;
  if (event.type === 'schedule') return Array.isArray(event.groups)
    && event.groups.every(group => GROUPS.includes(group))
    && new Set(event.groups).size === event.groups.length
    && (event.withdrawals == null || Array.isArray(event.withdrawals) && event.withdrawals.every(item =>
      Array.isArray(item) && item.length === 2 && event.groups.includes(item[0]) && day(item[1])));
  return event.type === 'emergency' && Array.isArray(event.changes) && event.changes.length > 0
    && new Set(event.changes.map(change => change?.[0])).size === event.changes.length
    && event.changes.every(change => Array.isArray(change) && change.length === 3
      && DISTRICTS.includes(change[0]) && states.has(change[1]) && states.has(change[2])
      && change[1] !== change[2] && change[2] !== 'unknown'
      && (change[1] !== 'unknown' || change[2] !== 'normal'));
}

export function validRing({ streamId, firstId, lastId, firstPreviousDigest, lastDigest, events } = {}) {
  if (!streamIdValid(streamId) || !nonnegative(lastId) || !digest(firstPreviousDigest) || !digest(lastDigest)
    || !Array.isArray(events) || events.length !== Math.min(lastId, EVENT_LIMIT)
    || firstId !== (lastId ? lastId - events.length + 1 : null)) return false;
  if (lastId <= EVENT_LIMIT && firstPreviousDigest !== hash(streamId)) return false;
  let tail = firstPreviousDigest;
  let lastAt = 0;
  for (const [index, event] of events.entries()) {
    if (!validEvent(event) || event.id !== firstId + index || isoMillis(event.at) < lastAt) return false;
    const { digest, ...body } = event;
    if (digest !== eventDigest(tail, body)) return false;
    tail = digest;
    lastAt = isoMillis(event.at);
  }
  return tail === lastDigest;
}

export function digestAt(ring, id) {
  if (id === ring.lastId) return ring.lastDigest;
  if (id === ring.firstId - 1) return ring.firstPreviousDigest;
  return id >= ring.firstId ? ring.events[id - ring.firstId]?.digest : undefined;
}

export function validSchedule(schedule) {
  return validSource(schedule?.source) && Array.isArray(schedule.dates) && schedule.dates.length === 2
    && schedule.dates.every(day) && Array.isArray(schedule.any) && schedule.any.length === 2
    && schedule.any.every(value => value == null || typeof value === 'boolean')
    && (schedule.source.fallback === undefined || schedule.source.fallback === true && schedule.source.updateKyiv === null
      && kyivDate(isoMillis(schedule.source.observedAt)) === schedule.dates[0]
      && [true, false, null].includes(schedule.source.emergency))
    && Object.keys(schedule.groups ?? {}).length === GROUPS.length
    && GROUPS.every(group => {
      const { hash: key, ...content } = schedule.groups[group] ?? {};
      return digest(key) && hash(JSON.stringify([schedule.dates, content])) === key;
    })
    && schedule.hash === hash(JSON.stringify([schedule.dates, schedule.any, GROUPS.map(group => schedule.groups[group].hash)]));
}

function validImageDays(state, schedules) {
  const { images, schedule } = state;
  if ((images.previousRevision !== null && (!oid(images.previousRevision) || images.previousRevision === images.revision))
    || (schedules.length > 1 && images.previousRevision !== schedules.at(-2).source.revision)) return false;
  const sources = new Map(schedules.map((item, index) => [item.source.revision, { item, index }]));

  function validGroup(group, days) {
    if (!days || typeof days !== 'object' || Object.keys(days).length !== schedule.dates.length) return false;
    const reconstructed = imageDaysFromHistory(group, schedules, state.events[0]?.id > 1);
    return schedule.dates.every(date => {
      const saved = days[date];
      if (!oid(saved?.revision)) return false;
      const { prior } = saved;
      const current = imageDay(schedule, group, date);
      if (prior !== null) {
        if (!oid(prior?.revision) || prior.revision === saved.revision || typeof prior.complete !== 'boolean') return false;
        slotsFor({ dates: [date], groups: { [group]: {
          intervals: [prior.intervals], complete: [prior.complete],
        } } }, group, 0);
        if (isDeepStrictEqual(current, { intervals: prior.intervals, complete: prior.complete })) return false;
      }
      const expected = reconstructed[date];
      if (expected?.revision && (expected.revision !== saved.revision || (expected.prior?.revision === null
        ? !prior || !isDeepStrictEqual(expected.prior, { ...prior, revision: null })
        : !isDeepStrictEqual(expected.prior, prior)))) return false;
      const source = sources.get(saved.revision);
      const baseline = sources.get(prior?.revision);
      return (!source || isDeepStrictEqual(imageDay(source.item, group, date), current))
        && (!baseline || (source && baseline.index < source.index
          && isDeepStrictEqual(imageDay(baseline.item, group, date), { intervals: prior.intervals, complete: prior.complete })));
    });
  }

  if (!validGroup(IMAGE_GROUP, images.days)) return false;
  if (!Object.hasOwn(images, 'groupDays')) return true;
  const { groupDays } = images;
  return groupDays && typeof groupDays === 'object' && Object.keys(groupDays).length === GROUPS.length - 1
    && GROUPS.every(group => group === IMAGE_GROUP || validGroup(group, groupDays[group]));
}

function validImages(state, schedules) {
  if (!Object.hasOwn(state, 'images')) return state.imageSet === undefined;
  const images = state.images;
  if (!state.schedule || !images || !digest(images.renderer) || images.revision !== state.schedule.source.revision
    || images.scheduleHash !== state.schedule.hash) return false;
  if (state.imageSet !== undefined && (typeof state.imageSet !== 'string'
    || !/^\d{13}\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(state.imageSet)
    || Number(state.imageSet.slice(0, 13)) !== isoMillis(state.publishedAt) || !images.groupDays)) return false;
  const blobs = new Map();
  for (const [, entry] of imageEntries(images)) {
    if (!digest(entry?.key) || !oid(entry.blob) || (blobs.get(entry.key) ?? entry.blob) !== entry.blob
      || ((state.imageSet !== undefined || entry.size !== undefined || entry.sha256 !== undefined) && !hasImageChecksum(entry))) return false;
    blobs.set(entry.key, entry.blob);
  }
  if (images.deliveryBasis && (!Array.isArray(images.deliveryHistory) || !images.deliveryHistory.every(validSchedule))) return false;
  if (Object.hasOwn(images, 'days')) return validImageDays(state, schedules) && validImageInputs(state.schedule, images)
    && validDeliveryInputs(state.schedule, images, schedules);
  if (Object.hasOwn(images, 'groupDays')) return false;
  const { prior } = images;
  const retained = retainedImagePrior(state);
  if (retained && !isDeepStrictEqual(prior, retained)) return false;
  if (prior === null) return validImageInputs(state.schedule, images);
  if (!(oid(prior?.revision) && prior.revision !== images.revision
    && Array.isArray(prior.dates) && prior.dates.length === 2 && prior.dates.every(day)
    && prior.dates[1] === nextDay(prior.dates[0])
    && Array.isArray(prior.intervals) && prior.intervals.length === 2 && Array.isArray(prior.complete)
    && prior.complete.length === 2)) return false;
  const schedule = { dates: prior.dates, groups: { [IMAGE_GROUP]: prior } };
  slotsFor(schedule, IMAGE_GROUP, 0);
  slotsFor(schedule, IMAGE_GROUP, 1);
  return validImageInputs(state.schedule, images);
}

export function validAddressCheckpoint(state) {
  const address = state.emergency?.address;
  return validAddress(address, state.generation, isoMillis(state.publishedAt))
    && (state.addressClock === undefined || state.addressClock === true && !!address
      || oid(state.addressClock) && !address?.supported);
}

function validate(state) {
  const published = isoMillis(state?.publishedAt);
  if (state?.version !== 1 || !positive(state.generation) || published == null || !oid(state.cursor)
    || !nonnegative(state.logicalAt) || state.logicalAt > published || !validDistricts(state.confirmed)
    || ![state.sourceAt, state.observedAt].every(value => value === null || nonnegative(value) && value <= published + 300_000)
    || !state.notice || !statuses.has(state.notice.evidence) || !oid(state.notice.source?.revision)
    || !(state.notice.source.blob == null || oid(state.notice.source.blob))
    || (state.notice.text != null && (typeof state.notice.text !== 'string' || !nonnegative(state.notice.observed)
      || !nonnegative(state.notice.anchor) || hash(state.notice.text) !== state.notice.source.attentionHash))
    || state.notice.buchaAnchor != null && (!nonnegative(state.notice.buchaAnchor) || state.notice.buchaAnchor > state.logicalAt)
    || !Array.isArray(state.anchors) || state.anchors.length > ANCHOR_LIMIT
    || new Set(state.anchors.map(anchor => anchor.hash)).size !== state.anchors.length
    || state.anchors.some(anchor => !digest(anchor.hash) || !nonnegative(anchor.at) || anchor.at > state.logicalAt
      || !Array.isArray(anchor.restricted) || anchor.restricted.some(district => !DISTRICTS.includes(district)))
    || !validDistricts(state.emergency?.districts) || !validDistricts(state.emergency?.confirmed)
    || state.emergency.hash !== operationalHash(state.emergency.districts)
    || operationalHash(state.emergency.confirmed) !== operationalHash(state.confirmed)
    || !statuses.has(state.emergency.evidence)
    || state.emergency.indicator !== undefined && (!validSource(state.emergency.indicator)
      || typeof state.emergency.indicator.active !== 'boolean'
      || isoMillis(state.emergency.indicator.observedAt) > state.observedAt
      || !isDeepStrictEqual(state.emergency.indicator, state.notice?.indicator))
    || !validBuchaCheckpoint(state, published)
    || !validAddressCheckpoint(state)
    || !validRegional(state.emergency.regional, state.generation, published)
    || !validRegionalHistory(state.regionalHistory, state.emergency.regional, state.generation, published)
    || state.emergency.validUntil != null && !(isoMillis(state.emergency.validUntil) > published)
    || (state.schedule == null ? state.order != null || state.scheduleVerification != null
      : !validSchedule(state.schedule) || !day(state.order?.day) || state.order.day !== state.schedule.dates[0]
        || (state.order.updated === null ? state.schedule.source.updateKyiv !== null
          : !validScheduleUpdate(state.order.updated, state.order.day, state.logicalAt))
        || !validSource(state.scheduleVerification)
        || state.schedule.source.fallback && (isoMillis(state.scheduleVerification.observedAt) < isoMillis(state.schedule.source.observedAt)
          || isoMillis(state.scheduleVerification.observedAt) > state.logicalAt
          || kyivDate(isoMillis(state.scheduleVerification.observedAt)) !== state.order.day))
    || !validRing({ ...state, firstId: state.events?.[0]?.id ?? null })
    || !state.payloads || typeof state.payloads !== 'object' || Array.isArray(state.payloads)) return false;
  const referenced = new Set(state.events.map(event => event.payload));
  if (Object.keys(state.payloads).length !== referenced.size) return false;
  if (state.events.length && isoMillis(state.events.at(-1).at) > state.logicalAt) return false;
  const latestSchedule = state.events.findLast(event => event.type === 'schedule');
  if (latestSchedule && (state.schedule?.hash !== latestSchedule.hash
    || hash(JSON.stringify(state.schedule) + '\n') !== latestSchedule.payload)) return false;
  for (const district of DISTRICTS) {
    const latest = state.events.findLast(event => event.changes?.some(change => change[0] === district));
    if (latest && latest.changes.find(change => change[0] === district)[2] !== state.confirmed[district]) return false;
  }
  const schedules = [];
  return state.events.every(event => {
    const bytes = state.payloads[event.payload];
    if (typeof bytes !== 'string' || hash(bytes) !== event.payload) return false;
    const payload = JSON.parse(bytes);
    if (!validSource(payload?.source) || payload.source.revision !== event.revision) return false;
    if (event.type === 'schedule') {
      if (state.images?.days) schedules.push(payload);
      return validSchedule(payload) && payload.hash === event.hash;
    }
    return validDistricts(payload.districts) && operationalHash(payload.districts) === event.hash
      && event.changes.every(([district, , to]) => payload.districts[district] === to);
  }) && validImages(state, schedules);
}

export function validateCheckpoint(state) {
  try {
    if (validate(state)) return;
  } catch {
    // Corrupt JSON structures and invalid archived payloads use the same recovery path.
  }
  throw new Error('Invalid publication checkpoint');
}

const NOTIFY_MS = 15 * 60_000;
const STALL_MS = 90 * 60_000;

function validPending(pending, cursor, baselines) {
  if (!Array.isArray(pending) || pending.length > DISTRICTS.length || !cursor && pending.length) return false;
  if (!baselines || typeof baselines !== 'object' || Array.isArray(baselines)
    || Object.entries(baselines).some(([district, value]) => !DISTRICTS.includes(district) || !states.has(value))) return false;
  const districts = new Set();
  for (const notice of pending) {
    const { event, change } = notice ?? {};
    const baseline = baselines[change?.[0]];
    if (!validEvent(event) || event.type !== 'emergency' || event.id > cursor.lastEventId
      || isoMillis(event.at) > isoMillis(cursor.publishedAt) || event.id === cursor.lastEventId && event.digest !== cursor.eventDigest
      || !Array.isArray(change) || change.length !== 3 || !states.has(baseline) || baseline === change[2]
      || !event.changes.some(entry => entry.every((value, i) => value === change[i])) || districts.has(change[0])) return false;
    districts.add(change[0]);
  }
  return true;
}

export function cursorDecision(cursor, { snapshot, events, commit }, now, pending = []) {
  const outcome = status => ({ status, notifications: [], expired: [] });
  const published = isoMillis(snapshot?.publishedAt);
  if (!Number.isFinite(now) || !oid(commit) || snapshot?.version !== 1 || snapshot.region !== REGION
    || !streamIdValid(snapshot.streamId) || !positive(snapshot.generation) || !nonnegative(snapshot.lastEventId)
    || !digest(snapshot.eventDigest) || published == null || published > now
    || !validDistricts(snapshot.emergency?.districts) || !validDistricts(snapshot.emergency?.confirmed)
    || snapshot.emergency.hash !== operationalHash(snapshot.emergency.districts)
    || !statuses.has(snapshot.emergency.evidence)
    || !validRegional(snapshot.emergency.regional, snapshot.generation, published)
    || (snapshot.emergency.evidence === 'available' || snapshot.emergency.validUntil != null)
      && !(isoMillis(snapshot.emergency.validUntil) > published)) return outcome('invalid');

  if (cursor) {
    if (!streamIdValid(cursor.streamId) || !positive(cursor.generation) || !nonnegative(cursor.lastEventId)
      || !digest(cursor.eventDigest) || !oid(cursor.commit) || isoMillis(cursor.publishedAt) == null) return outcome('invalid');
    if (cursor.streamId !== snapshot.streamId) return outcome('replacement');
    if (cursor.generation > snapshot.generation || cursor.lastEventId > snapshot.lastEventId
      || isoMillis(cursor.publishedAt) > published) return outcome('rollback');
    if (cursor.generation === snapshot.generation && (cursor.commit !== commit
      || cursor.lastEventId !== snapshot.lastEventId)) return outcome('conflict');
  }
  const savedBaselines = cursor?.baselines === undefined ? {} : cursor.baselines;
  if (!validPending(pending, cursor, savedBaselines)) return outcome('invalid');

  const unchanged = cursor?.lastEventId === snapshot.lastEventId;
  if (unchanged && cursor.eventDigest !== snapshot.eventDigest) return outcome('conflict');
  if ((!unchanged || events != null) && (events?.version !== 1 || events.region !== REGION
    || snapshot.generation !== events.generation || snapshot.publishedAt !== events.publishedAt
    || snapshot.streamId !== events.streamId || snapshot.lastEventId !== events.lastId
    || snapshot.eventDigest !== events.lastDigest || !validRing(events)
    || (events.events.length && isoMillis(events.events.at(-1).at) > published))) return outcome('invalid');

  if (now - published >= STALL_MS) return outcome('stalled');
  const next = { streamId: snapshot.streamId, generation: snapshot.generation,
    lastEventId: snapshot.lastEventId, eventDigest: snapshot.eventDigest, publishedAt: snapshot.publishedAt, commit, baselines: {} };
  if (!cursor) return { ...outcome('baseline'), cursor: next, pending: [] };
  if (!unchanged) {
    const anchor = digestAt(events, cursor.lastEventId);
    if (anchor == null) return { ...outcome('gap'), cursor: next, pending: [] };
    if (anchor !== cursor.eventDigest) return outcome('conflict');
  }

  const baselines = Object.assign(next.baselines, savedBaselines);
  const byDistrict = new Map(pending.map(notice => [notice.change[0], notice]));
  const expired = [];
  function expire(district, through) {
    const notice = byDistrict.get(district);
    if (!notice) return;
    const cutoff = isoMillis(notice.event.at) + NOTIFY_MS;
    if (through < cutoff) return;
    byDistrict.delete(district);
    expired.push({ eventId: notice.event.id, district, at: new Date(cutoff).toISOString() });
  }
  if (!unchanged) {
    for (const event of events.events) {
      if (event.id <= cursor.lastEventId || event.type !== 'emergency') continue;
      for (const change of event.changes) {
        const [district, from, to] = change;
        expire(district, isoMillis(event.at));
        const baseline = baselines[district] ?? from;
        if (baseline === to) {
          delete baselines[district];
          byDistrict.delete(district);
        } else {
          baselines[district] = baseline;
          byDistrict.set(district, { event, change });
        }
      }
    }
  }

  for (const district of byDistrict.keys()) expire(district, now);
  const { emergency } = snapshot;
  const remaining = [...byDistrict.values()].filter(({ change: [district, , to] }) =>
    emergency.confirmed[district] === to).sort((a, b) => a.event.id - b.event.id);
  const notifications = emergency.evidence === 'available' && isoMillis(emergency.validUntil) > now
    ? remaining.filter(({ change: [district, , to] }) => emergency.districts[district] === to)
      .map(({ event, change }) => ({ event, change }))
    : [];
  return { status: cursor.generation === snapshot.generation ? 'current' : 'advance',
    cursor: next, pending: remaining, notifications, expired };
}
