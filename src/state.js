import { nextRegional } from './regional.js';
import { classify, classifyBucha, DISTRICTS } from './emergency.js';
import { buchaView, observeBucha, seedBucha } from './bucha.js';
import { GROUPS, hash, normalizeSchedule, scheduleOrder } from './schedule.js';
import { AGGREGATE_MANIFEST, IMAGE_MANIFEST, advanceImageDays, aggregateManifest, imageManifest, mainDeliveryPairs, recoverImageDays } from './schedule-images.js';
import { isoMillis } from './time.js';

export const REGION = 'kyiv-region';
export const FRESH_MS = 2 * 60 * 60_000;
const REFRESH_MS = 45 * 60_000;
const HEARTBEAT_MS = 60 * 60_000;
const SKEW_MS = 5 * 60_000;
const CHECKPOINT_EVERY = 96;
export const EVENT_LIMIT = 128;
export const ANCHOR_LIMIT = 64;
const VERSION = 1;
const iso = ms => new Date(ms).toISOString();
const emptyDistricts = Object.fromEntries(DISTRICTS.map(district => [district, 'unknown']));
export const oid = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
export const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
export const streamIdValid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const districtsHash = districts => hash(JSON.stringify(DISTRICTS.map(district => districts[district])));
export const eventDigest = (previous, event) => hash(JSON.stringify([previous, event]));
const initialDigest = streamId => hash(streamId);

export function emptyState(streamId = '00000000-0000-0000-0000-000000000000') {
  return { version: VERSION, streamId, generation: 0, publishedAt: null,
    cursor: null, logicalAt: null, sourceAt: null, observedAt: null, order: null, notice: null, anchors: [],
    schedule: null, scheduleVerification: null, confirmed: { ...emptyDistricts }, emergency: null,
    lastId: 0, firstPreviousDigest: initialDigest(streamId), lastDigest: initialDigest(streamId), events: [], payloads: {} };
}

function append(state, event, payload) {
  if (payload) {
    const bytes = JSON.stringify(payload) + '\n';
    event.payload = hash(bytes);
    state.payloads[event.payload] = bytes;
  }
  const body = { id: ++state.lastId, ...event };
  const chain = eventDigest(state.lastDigest, body);
  state.lastDigest = chain;
  state.events.push({ ...body, digest: chain });
  if (state.events.length > EVENT_LIMIT) {
    const retired = state.events.shift();
    state.firstPreviousDigest = retired.digest;
    if (retired.payload && !state.events.some(item => item.payload === retired.payload)) delete state.payloads[retired.payload];
  }
}

function decisionAt(notice, at) {
  if (!notice?.text) {
    return { districts: emptyDistricts, until: null, evidence: notice?.evidence ?? 'missing' };
  }
  const end = notice.observed + FRESH_MS;
  if (at >= end) return { districts: emptyDistricts, until: null, evidence: 'expired' };
  const decision = classify(notice.text, at, notice.anchor);
  const bucha = classifyBucha(notice.text, at, notice.buchaAnchor ?? notice.anchor);
  const known = Object.values(decision.districts).some(status => status !== 'unknown');
  const evidence = known ? 'available' : decision.ended && decision.until == null ? 'expired' : 'ambiguous';
  return { ...decision, bucha, scopedUntil: decision.until,
    until: evidence === 'expired' ? null : Math.min(end, decision.until ?? Infinity), evidence };
}

function publishEvidence(state, at) {
  const decision = decisionAt(state.notice, at);
  const previous = state.emergency;
  const hash = districtsHash(decision.districts);
  const priorUntil = isoMillis(previous?.validUntil);
  const until = decision.until;
  const bucha = buchaView(state.bucha, decision.bucha, state.notice?.observed + FRESH_MS, at, previous?.bucha);
  const deadlineChanged = until !== priorUntil && (until == null || priorUntil == null || at >= priorUntil
    || until < priorUntil || until - priorUntil >= REFRESH_MS);
  const indicator = state.notice?.indicator ?? previous?.indicator;
  if (indicator?.revision === previous?.indicator?.revision && previous?.hash === hash && previous.evidence === decision.evidence && !deadlineChanged
    && districtsHash(previous.confirmed) === districtsHash(state.confirmed)
    && JSON.stringify(previous.bucha) === JSON.stringify(bucha)) return false;
  state.emergency = { hash, districts: decision.districts, confirmed: { ...state.confirmed }, evidence: decision.evidence,
    validUntil: until == null ? null : iso(until), source: state.notice?.source ?? null, bucha,
    ...(indicator && { indicator }) };
  return true;
}

function acceptSchedule(state, row, order, observed) {
  if (!order) return false;
  const { meta, fact } = row.json;
  const fallback = meta.fallback === true;
  if (fallback && (meta.emergency != null && typeof meta.emergency !== 'boolean' || !oid(row.blob))) return false;
  const schedule = normalizeSchedule(fact, fallback);
  if (!schedule) return false;
  const emergency = fallback ? meta.emergency ?? null : meta.emergency === true ? true : undefined;
  state.order = order;
  const { revision, blob, json } = row;
  const verified = { revision, blob, observedAt: iso(observed) };
  if (state.schedule?.hash === schedule.hash && !!state.schedule.source.fallback === fallback
    && state.schedule.source.emergency === emergency) {
    if (observed - isoMillis(state.scheduleVerification.observedAt) < REFRESH_MS) return false;
    state.scheduleVerification = verified;
    return true;
  }
  const previous = state.schedule;
  const groups = GROUPS.filter(group => previous?.groups[group].hash !== schedule.groups[group].hash);
  const withdrawals = groups.flatMap(group => schedule.dates.flatMap((date, i) => {
    const prior = previous?.dates.indexOf(date) ?? -1;
    return prior !== -1 && previous.groups[group].intervals[prior] != null && schedule.groups[group].intervals[i] == null
      ? [[group, date]] : [];
  }));
  const contentHash = digest(json.meta.contentHash) ? json.meta.contentHash : null;
  state.schedule = { ...schedule, source: { ...verified, updateKyiv: fallback ? null : order.updated, contentHash,
    ...(fallback && { fallback: true }), ...(emergency !== undefined && { emergency }) } };
  state.scheduleVerification = verified;
  append(state, { type: 'schedule', revision, at: iso(state.logicalAt), hash: schedule.hash, groups,
    ...(withdrawals.length ? { withdrawals } : {}) }, state.schedule);
  return true;
}

function observe(state, row, at) {
  const { json, revision, blob } = row;
  const body = json?.regionId === REGION && json.meta?.schemaVersion === '1.0.0';
  const checked = isoMillis(json?.lastUpdateStatus?.at);
  const observed = isoMillis(json?.lastUpdated);
  const status = json?.lastUpdateStatus;
  if (body && checked != null && state.sourceAt != null && checked < state.sourceAt) return false;
  const validClock = body && checked != null && checked <= at + SKEW_MS;
  const parsed = validClock && status.status === 'parsed' && status.ok === true && status.code === 200
    && observed != null && Math.abs(checked - observed) <= SKEW_MS && observed <= at && at - observed < FRESH_MS;
  if (parsed && state.observedAt != null && observed < state.observedAt) return false;
  if (validClock) state.sourceAt = checked;
  if (parsed) state.observedAt = observed;

  const text = typeof json?.attention?.text === 'string' && json.attention.text.trim() ? json.attention.text : null;
  const attentionHash = parsed && text != null && hash(text) === json.meta.attentionHash ? json.meta.attentionHash : null;
  const source = { revision, blob, observedAt: parsed ? iso(observed) : null, attentionHash };
  const stored = state.anchors.find(item => item.hash === attentionHash);
  const anchor = stored?.at ?? observed;
  const evidence = !body ? (blob == null ? 'missing' : 'invalid') : !parsed ? 'failed' : text ? 'invalid' : 'missing';
  const buchaAnchor = state.bucha.anchors.find(item => item.hash === attentionHash)?.at ?? observed;
  // A valid restriction can postdate the throttled schedule verification, even on a rejected schedule.
  let indicator = state.notice?.indicator ?? state.emergency?.indicator;
  if (parsed && oid(blob) && typeof json.meta.emergency === 'boolean'
    && (json.meta.emergency || indicator?.active) && revision !== indicator?.revision)
    indicator = { active: json.meta.emergency, revision, blob, observedAt: source.observedAt };
  state.notice = { observed, anchor, buchaAnchor, text: attentionHash ? text : null, evidence, source,
    ...(indicator && { indicator }) };
  const order = parsed && scheduleOrder(json.fact, at, state.order, json.meta.fallback === true ? observed : null);
  const changed = acceptSchedule(state, row, order, observed);

  if (!attentionHash) return changed;
  const decision = decisionAt(state.notice, at);
  const buchaChanged = observeBucha(state.bucha, decision.bucha, state.generation + 1, at, attentionHash, buchaAnchor);
  const known = DISTRICTS.filter(district => decision.districts[district] !== 'unknown');
  const changes = [];
  for (const district of known) {
    const from = state.confirmed[district];
    const to = decision.districts[district];
    if (from !== to && (from !== 'unknown' || to !== 'normal')) changes.push([district, from, to]);
    state.confirmed[district] = to;
  }
  const timeScoped = decision.ended || decision.scopedUntil != null;
  if (timeScoped) {
    const restricted = known.filter(district => ['active', 'partial'].includes(decision.districts[district]));
    state.anchors = [...state.anchors.filter(item => item !== stored),
      { hash: attentionHash, at: anchor, restricted: [...new Set([...(stored?.restricted ?? []), ...restricted])] }]
      .slice(-ANCHOR_LIMIT);
  }
  const cancelled = changes.filter(([, , to]) => to === 'normal').map(([district]) => district);
  if (cancelled.length) {
    state.anchors = state.anchors.filter(({ restricted }) => !restricted.some(district => cancelled.includes(district))
      || !restricted.every(district => state.confirmed[district] === 'normal'));
  }
  if (changes.length) {
    append(state, { type: 'emergency', revision, at: iso(at), hash: districtsHash(state.confirmed), changes },
      { districts: { ...state.confirmed }, source });
  }
  return changed || buchaChanged || changes.length > 0 || timeScoped && !stored;
}

export function advance(previous, observations, now, timerHorizon = now, announcements) {
  if (!Number.isFinite(now) || !Number.isFinite(timerHorizon) || timerHorizon > now) throw new Error('Invalid evaluation clock');
  const state = structuredClone(previous);
  state.bucha ??= seedBucha(previous.confirmed.bucha, previous.notice?.text
    ? classifyBucha(previous.notice.text, previous.logicalAt, previous.notice.anchor) : null, previous.anchors, previous.notice);
  let changed = false;
  let count = 0;
  let previousSchedule;
  let imageDays;
  const seen = new Set([previous.cursor]);

  for (const row of observations) {
    if (seen.has(row.revision)) continue;
    const at = isoMillis(row.at);
    if (!oid(row.revision) || (row.blob != null && !oid(row.blob)) || at == null || at > now) {
      throw new Error('Invalid upstream revision or clock');
    }
    seen.add(row.revision);
    state.logicalAt = Math.max(state.logicalAt ?? at, at);
    const before = state.schedule;
    changed = observe(state, row, state.logicalAt) || changed;
    if (before !== state.schedule) {
      imageDays = advanceImageDays(imageDays ?? recoverImageDays(previous), before, state.schedule);
      previousSchedule = before;
    }
    state.cursor = row.revision;
    count++;
  }
  if (!state.cursor) return { changed: false, state: previous };
  const at = Math.max(state.logicalAt, timerHorizon, isoMillis(previous.publishedAt) ?? 0);
  const prior = state.emergency?.regional;
  const history = state.regionalHistory ?? {};
  const regional = nextRegional(prior, announcements, state.generation + 1, at, history);
  if (regional !== prior) state.regionalHistory = history;
  changed = publishEvidence(state, at) || regional !== prior || changed;
  if (regional) state.emergency.regional = regional;
  changed ||= count >= CHECKPOINT_EVERY || previous.cursor == null || at - isoMillis(previous.publishedAt) >= HEARTBEAT_MS;
  if (!changed) return { changed, state: previous };
  delete state.imageSet;
  state.generation++;
  state.publishedAt = iso(at);
  if (previousSchedule !== undefined) {
    delete state.images;
    return { changed, state, previousSchedule, previousImages: previous.images, imageDays };
  }
  return { changed, state };
}

export function render(state) {
  const header = { version: VERSION, region: REGION, streamId: state.streamId,
    generation: state.generation, publishedAt: state.publishedAt };
  const snapshot = { ...header, timezone: 'Europe/Kyiv', lastEventId: state.lastId, eventDigest: state.lastDigest,
    ...(state.imageSet && { imageSet: state.imageSet }),
    schedule: state.schedule, scheduleVerification: state.scheduleVerification, emergency: state.emergency };
  const files = {
    'checkpoint.json': state,
    'v1/snapshot.json': snapshot,
    'v1/emergency.json': { ...header, ...state.emergency },
    'v1/events.json': { ...header, firstId: state.events[0]?.id ?? null, lastId: state.lastId,
      firstPreviousDigest: state.firstPreviousDigest, lastDigest: state.lastDigest, events: state.events },
  };
  if (state.images) files[IMAGE_MANIFEST] = imageManifest(state.images, state.imageSet);
  if (state.images?.groupDays) files[AGGREGATE_MANIFEST] = aggregateManifest(state.images, state.schedule.dates, state.imageSet);
  if (state.images?.delivery) Object.assign(files, mainDeliveryPairs(state.images));
  const { hash: scheduleHash, dates, any, source, groups } = state.schedule ?? {};
  for (const group of GROUPS) {
    files[`v1/groups/${group}.json`] = { ...header, timezone: 'Europe/Kyiv',
      group, scheduleHash, dates, any, source, verification: state.scheduleVerification, schedule: groups?.[group] ?? null };
  }
  const publicFiles = Object.fromEntries(Object.entries(files).map(([name, body]) => [name, JSON.stringify(body) + '\n']));
  for (const [key, bytes] of Object.entries(state.payloads).sort()) publicFiles[`v1/payloads/${key}.json`] = bytes;
  return publicFiles;
}
