import { imageObjectKey } from './image-storage.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { crc32, inflateSync } from 'node:zlib';
import { prepareScheduleChart } from './schedule-chart.js';
import { GROUPS, hash } from './schedule.js';
import { isoMillis } from './time.js';

export const IMAGE_GROUP = 'GPV6.2';
export const MAX_AGGREGATE_BASELINES = 4;
export const MAX_IMAGE_OBJECTS = 6 + 1 + 2 * MAX_AGGREGATE_BASELINES;
const PREFIX = `v1/images/${IMAGE_GROUP}`;
export const IMAGE_MANIFEST = PREFIX + '.json';
const AGGREGATE_PREFIX = 'v1/images/gpv-all';
export const AGGREGATE_MANIFEST = AGGREGATE_PREFIX + '.json';
const groupVariants = [
  ['plain', PREFIX + '.png', false],
  ['changes', PREFIX + '-changes.png', true],
];
const aggregateVariants = [
  ['today', AGGREGATE_PREFIX + '-today.png', false, 0],
  ['todayChanges', AGGREGATE_PREFIX + '-today-changes.png', true, 0],
  ['tomorrow', AGGREGATE_PREFIX + '-tomorrow.png', false, 1],
  ['tomorrowChanges', AGGREGATE_PREFIX + '-tomorrow-changes.png', true, 1],
];
const allVariants = [...groupVariants, ...aggregateVariants];
const deliveryTypes = [['main', 'plain', 'changes'], ['today', 'today', 'todayChanges', 0],
  ['tomorrow', 'tomorrow', 'tomorrowChanges', 1]];
const deliveryPath = (type, sha256) => `v1/images/delivery/${type}/${sha256}.png`;
const variants = images => Object.hasOwn(images, 'groupDays') ? allVariants : groupVariants;
const signature = Buffer.from('89504e470d0a1a0a', 'hex');
const end = Buffer.from('0000000049454e44ae426082', 'hex');
const require = createRequire(import.meta.url);

export const blobId = bytes => createHash('sha1').update(`blob ${Buffer.byteLength(bytes)}\0`).update(bytes).digest('hex');

export function hasImageChecksum(image) {
  return Number.isSafeInteger(image?.size) && image.size >= 57 && image.size <= 1024 * 1024
    && typeof image.sha256 === 'string' && /^[a-f0-9]{64}$/.test(image.sha256);
}

export function validSchedulePng(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 57 || bytes.length > 1024 * 1024 || !bytes.subarray(0, 8).equals(signature)
    || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR'
    || bytes[24] !== 8 || bytes[25] !== 6 || bytes[28] !== 0
    || !bytes.subarray(-12).equals(end)) return false;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  const pixels = width * height;
  // A 12-row matrix can show both the change and unknown legends.
  if (!pixels || pixels > 1325 * 1094) return false;
  const chunks = [];
  const last = bytes.length - end.length;
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const size = bytes.readUInt32BE(offset);
    const next = offset + 12 + size;
    if (next > bytes.length || crc32(bytes.subarray(offset + 4, next - 4)) !== bytes.readUInt32BE(next - 4)) return false;
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    if ((type === 'IHDR' && offset !== 8) || (type === 'IEND' && offset !== last)) return false;
    if (type === 'IDAT') chunks.push(bytes.subarray(offset + 8, next - 4));
    offset = next;
  }
  if (offset !== bytes.length || !chunks.length) return false;
  try {
    // The capped pngjs inflate can return pixels without verifying the entire zlib stream.
    const compressed = Buffer.concat(chunks);
    const expected = (width * 4 + 1) * height;
    const stream = inflateSync(compressed, { maxOutputLength: expected, info: true });
    if (stream.buffer.length !== expected || stream.engine.bytesWritten !== compressed.length) return false;
    const { PNG } = require('pngjs');
    return PNG.sync.read(bytes, { checkCRC: true }).data.length === pixels * 4;
  } catch {
    return false;
  }
}

export function imageEntries(images) {
  if (!images) return [];
  return [...new Map([
    ...variants(images).map(([variant, path]) => [path, images[variant]]),
    ...Object.values(images.delivery ?? {}).flatMap(entries => Object.values(entries).map(({ path, image }) => [path, image])),
  ])];
}

const comparisons = days => Object.fromEntries(Object.entries(days).map(([date, entry]) =>
  [date, { revision: entry.revision, previousRevision: entry.prior?.revision ?? null }]));

function imageReference(path, { blob, size, sha256 }, imageSet) {
  return { path, blob, ...(size !== undefined && { size, sha256 }),
    ...(imageSet && { objectKey: imageObjectKey(imageSet, sha256) }) };
}

function deliveryReferences(images, type) {
  return Object.fromEntries(Object.entries(images.delivery[type]).filter(([baseline]) => !baseline.includes('.'))
    .map(([baseline, { image: { blob, sha256, size } }]) => [baseline, [blob, sha256, size]]));
}

export function mainDeliveryPairs(images) {
  const files = {};
  for (const [baseline, { image: { blob, sha256, size } }] of Object.entries(images.delivery.main)) {
    const [first, second] = baseline.split('.');
    if (second) (files[`v1/images/delivery/main/${first}.json`] ??= {})[second] = [blob, sha256, size];
  }
  return files;
}

export function imageManifest(images, imageSet) {
  const { revision, scheduleHash, renderer, days, prior } = images;
  return { group: IMAGE_GROUP, revision, scheduleHash, renderer, previousRevision: days ? images.previousRevision : prior?.revision ?? null,
    ...Object.fromEntries(groupVariants.map(([variant, path]) => [variant, imageReference(path, images[variant], imageSet)])),
    ...(days && { comparisons: comparisons(days) }),
    ...(images.delivery && { delivery: deliveryReferences(images, 'main') }) };
}

export function aggregateManifest(images, dates, imageSet) {
  const { revision, scheduleHash, renderer, previousRevision } = images;
  return { revision, scheduleHash, renderer, previousRevision,
    ...(images.delivery && { todayDelivery: deliveryReferences(images, 'today'),
      tomorrowDelivery: deliveryReferences(images, 'tomorrow') }),
    comparisons: Object.fromEntries(GROUPS.map(group => [group, comparisons(daysForGroup(images, group))])),
    ...Object.fromEntries(aggregateVariants.map(([variant, path, , index]) =>
      [variant, { date: dates[index], ...imageReference(path, images[variant], imageSet) }])) };
}

let fingerprint;
function rendererFingerprint() {
  if (!fingerprint) {
    const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url)));
    const sources = ['schedule-png.js', 'schedule-chart.js', 'time.js', 'chart-assets/outage.svg',
      'chart-assets/LiberationSans-Regular.ttf', 'chart-assets/LiberationSans-Bold.ttf'];
    fingerprint = hash(JSON.stringify([lock.packages['node_modules/@resvg/resvg-wasm'].integrity,
      process.versions.icu, process.versions.tz,
      ...sources.map(path => hash(readFileSync(new URL(path, import.meta.url))))]));
  }
  return fingerprint;
}

function compactPrior(schedule) {
  if (!schedule) return null;
  const { intervals, complete } = schedule.groups[IMAGE_GROUP];
  return { revision: schedule.source.revision, dates: schedule.dates, intervals, complete };
}

export function retainedImagePrior(state) {
  const last = state.events.findLastIndex(event => event.type === 'schedule');
  const event = state.events.findLast((item, index) => index < last && item.type === 'schedule');
  return event ? compactPrior(JSON.parse(state.payloads[event.payload])) : null;
}

export function imageDay(schedule, group, date) {
  const index = schedule?.dates.indexOf(date) ?? -1;
  if (index < 0) return null;
  const { intervals, complete } = schedule.groups[group];
  return { intervals: intervals[index], complete: complete[index] };
}

const daysForGroup = (images, group) => group === IMAGE_GROUP ? images.days : images.groupDays[group];

function advanceGroupDays(group, days, before, schedule, revision = schedule.source.revision) {
  return Object.fromEntries(schedule.dates.map(date => {
    const prior = imageDay(before, group, date);
    const saved = days?.[date];
    if (saved && isDeepStrictEqual(prior, imageDay(schedule, group, date))) return [date, saved];
    return [date, { revision, prior: prior && { revision: saved ? saved.revision : before.source.revision, ...prior } }];
  }));
}

export function advanceImageDays(days, before, schedule) {
  return Object.fromEntries(GROUPS.map(group => [group, advanceGroupDays(group, days[group], before, schedule)]));
}

export function imageDaysFromHistory(group, schedules, clipped = false, before = null) {
  let days = before ? advanceGroupDays(group, null, null, before) : {};
  for (const schedule of schedules) {
    days = advanceGroupDays(group, days, before, schedule, clipped ? null : schedule.source.revision);
    before = schedule;
    clipped = false;
  }
  return days;
}

export function recoverImageDays(state) {
  if (!state.schedule) return {};
  if (state.images?.groupDays) return { [IMAGE_GROUP]: state.images.days, ...state.images.groupDays };
  const schedules = state.events.filter(event => event.type === 'schedule')
    .map(event => JSON.parse(state.payloads[event.payload]));
  const prior = state.images?.prior;
  const before = schedules.length < 2 && prior
    ? { dates: prior.dates, source: { revision: prior.revision }, groups: { [IMAGE_GROUP]: prior } } : null;
  const history = schedules.length ? schedules : [state.schedule];
  return Object.fromEntries(GROUPS.map(group => [group, group === IMAGE_GROUP
    ? state.images?.days ?? imageDaysFromHistory(group, history, false, before)
    : imageDaysFromHistory(group, history)]));
}

function imageInput(schedule, images, compare, index, actualPrior) {
  const group = index === undefined ? IMAGE_GROUP : null;
  let previous = null;
  if (compare) {
    const { days, prior } = images;
    if (days) {
      const groups = Object.fromEntries((group ? [group] : GROUPS).map(key => {
        const baselines = schedule.dates.map(date => daysForGroup(images, key)[date].prior);
        return [key, { intervals: baselines.map(day => day?.intervals ?? null),
          complete: baselines.map(day => day?.complete ?? false) }];
      }));
      previous = { dates: schedule.dates, groups };
    } else if (prior) {
      previous = { dates: prior.dates, groups: { [IMAGE_GROUP]: prior } };
    }
  }
  const chart = prepareScheduleChart(schedule, { group, date: schedule.dates[index], previous: actualPrior ?? previous });
  return { chart, key: hash(JSON.stringify([images.renderer, chart])) };
}

function deliverySchedule({ source, dates, any, groups }) {
  return { source: { revision: source.revision }, dates, any,
    groups: Object.fromEntries(GROUPS.map(group => {
      const { intervals, complete } = groups[group];
      return [group, { intervals, complete }];
    })) };
}

function deliveryHistory(schedule, histories) {
  return [...new Map(histories.filter(prior => prior && prior.source.revision !== schedule.source.revision
    && prior.dates.some(date => schedule.dates.includes(date)))
    .map(prior => [prior.source.revision, deliverySchedule(prior)])).values()];
}

// A guarded revision can be delivered or skipped independently by each chart.
function* oldDeliveryInputs(schedule, histories) {
  const sources = histories.filter(prior => prior.source.revision !== schedule.source.revision
    && prior.dates.some((date, i) => schedule.dates.includes(date) && (i === 0 || prior.any[i] !== null)));
  for (const [type, plain, changes, index] of deliveryTypes) {
    if (index !== undefined && schedule.any[index] === null) continue;
    for (const prior of sources) {
      if (index !== undefined) {
        const i = prior.dates.indexOf(schedule.dates[index]);
        if (i < 0 || prior.any[i] === null) continue;
      }
      yield { type, plain, changes, index, baseline: prior.source.revision, prior };
    }
  }
  if (schedule.any[1] === null) return;
  // A previous main photo may have shown today while withdrawing its tomorrow row.
  // The last successful photo for tomorrow can then be a different revision.
  const [today, tomorrow] = schedule.dates;
  const [type, plain, changes, index] = deliveryTypes[0];
  for (const [i, first] of sources.entries()) {
    if (first.dates[0] !== today || first.any[1] !== null) continue;
    for (const second of sources.slice(0, i)) {
      if (second.dates[0] !== today || second.any[1] === null) continue;
      const a = first.groups[IMAGE_GROUP], b = second.groups[IMAGE_GROUP];
      const prior = { dates: [today, tomorrow], groups: { [IMAGE_GROUP]: {
        intervals: [a.intervals[0], b.intervals[1]], complete: [a.complete[0], b.complete[1]],
      } } };
      yield { type, plain, changes, index, baseline: `${first.source.revision}.${second.source.revision}`, prior };
    }
  }
}

function hasDeliveryDate(prior, date, main) {
  const index = prior?.dates.indexOf(date);
  return index >= 0 && (prior.any[index] !== null || main && index === 0);
}

function* deliveryInputs(schedule, basis, history) {
  const get = revision => revision === schedule.source.revision ? schedule
    : history.find(prior => prior.source.revision === revision);
  const [first, second] = basis.main;
  if (first && (second && first !== second || first !== schedule.source.revision)) {
    const days = basis.main.map((revision, slot) => {
      if (revision === null) return null;
      const prior = get(revision);
      if (!hasDeliveryDate(prior, schedule.dates[slot], true)) throw new Error('Missing dated main baseline input');
      return imageDay(prior, IMAGE_GROUP, schedule.dates[slot]);
    });
    const prior = { dates: schedule.dates, groups: { [IMAGE_GROUP]: {
      intervals: days.map(day => day?.intervals ?? null), complete: days.map(day => day?.complete ?? false),
    } } };
    yield { type: 'main', plain: 'plain', changes: 'changes', index: undefined,
      baseline: second && first !== second ? `${first}.${second}` : first, prior };
  }

  for (const [type, plain, changes, index] of deliveryTypes.slice(1)) {
    for (const baseline of basis[type]) {
      if (baseline === schedule.source.revision) continue;
      const prior = get(baseline);
      if (!hasDeliveryDate(prior, schedule.dates[index], false)) throw new Error(`Missing dated ${type} baseline input`);
      yield { type, plain, changes, index, baseline, prior };
    }
  }
}

function validDeliveryPlan(schedule, basis, history) {
  const revision = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
  return basis && Object.keys(basis).length === 3 && Array.isArray(basis.main) && basis.main.length === 2
    && basis.main.every(value => value === null || revision(value))
    && (basis.main[1] === null || basis.main[0] !== null && schedule.any[1] !== null)
    && ['today', 'tomorrow'].every((type, index) => Array.isArray(basis[type])
      && basis[type].length <= MAX_AGGREGATE_BASELINES && basis[type].every(revision)
      && new Set(basis[type]).size === basis[type].length
      && (basis[type].length === 0 || schedule.any[index] !== null))
    && Array.isArray(history)
    && isDeepStrictEqual(history.map(prior => prior.source.revision), [...new Set([
      ...basis.main, ...basis.today, ...basis.tomorrow,
    ].filter(value => value !== null && value !== schedule.source.revision))].sort());
}

function deliveryReference(type, plain, changes, image, images) {
  const variant = allVariants.find(([name]) => (name === plain || name === changes) && images[name].key === image.key);
  return { path: variant?.[1] ?? deliveryPath(type, image.sha256), image };
}

export function validDeliveryInputs(schedule, images, histories) {
  if (images.delivery === undefined) return !Object.hasOwn(images, 'deliveryBasis') && !Object.hasOwn(images, 'deliveryHistory');
  const history = images.deliveryHistory;
  const basis = images.deliveryBasis;
  if (basis) {
    if (!validDeliveryPlan(schedule, basis, history)) return false;
  } else {
    // The compatible writer can still verify the guarded tree of the original variant writer.
    if (!Array.isArray(history) || !isDeepStrictEqual(history, deliveryHistory(schedule, history))) return false;
    const retained = new Map(histories.map(prior => [prior.source.revision, deliverySchedule(prior)]));
    if (history.some(prior => {
      const known = retained.get(prior.source.revision);
      return !/^[a-f0-9]{40}$/.test(prior.source.revision) || known && !isDeepStrictEqual(known, prior);
    })) return false;
  }
  const types = Object.keys(images.delivery);
  if (types.length !== deliveryTypes.length || deliveryTypes.some(([type]) => !images.delivery[type])) return false;
  const currentRenderer = images.renderer === rendererFingerprint();
  const counts = { main: 0, today: 0, tomorrow: 0 };
  const inputs = basis ? deliveryInputs(schedule, basis, history) : oldDeliveryInputs(schedule, history);
  for (const { type, plain, changes, index, baseline, prior } of inputs) {
    const entry = images.delivery[type][baseline];
    if (!entry?.image || !hasImageChecksum(entry.image)
      || !isDeepStrictEqual(entry, deliveryReference(type, plain, changes, entry.image, images))
      || currentRenderer && imageInput(schedule, images, false, index, prior).key !== entry.image.key) return false;
    counts[type]++;
  }
  return types.every(type => Object.keys(images.delivery[type]).length === counts[type]);
}

export function validImageInputs(schedule, images) {
  // An older renderer's keys remain readable so the next generation can replace them.
  return images.renderer !== rendererFingerprint() || variants(images).every(([variant, , compare, index]) =>
    imageInput(schedule, images, compare, index).key === images[variant].key);
}

export async function withScheduleImages(result, at, { renderer, render, damagedImages, deliveryPlan = null } = {}) {
  const { state, previousSchedule } = result;
  const pngs = new Map();
  if (!state.schedule) return { ...result, pngs };
  const { hash: scheduleHash, source: { revision } } = state.schedule;
  renderer ??= rendererFingerprint();
  const cached = state.images ?? result.previousImages;
  if (deliveryPlan && !validDeliveryPlan(state.schedule, deliveryPlan.basis, deliveryPlan.history)) {
    throw new Error('Invalid or oversized schedule delivery baseline plan');
  }
  const samePlan = deliveryPlan === null ? !cached?.delivery
    : isDeepStrictEqual(cached?.deliveryBasis, deliveryPlan.basis)
      && isDeepStrictEqual(cached.deliveryHistory, deliveryPlan.history);
  if (cached === state.images && cached?.groupDays && samePlan && !damagedImages?.size && cached.renderer === renderer
    && cached.revision === revision && cached.scheduleHash === scheduleHash
    && imageEntries(cached).every(([, image]) => hasImageChecksum(image))) {
    return { ...result, pngs };
  }

  const previousRevision = previousSchedule !== undefined ? previousSchedule?.source.revision ?? null
    : cached?.days ? cached.previousRevision : cached?.prior?.revision ?? retainedImagePrior(state)?.revision ?? null;
  const { [IMAGE_GROUP]: days, ...groupDays } = result.imageDays ?? recoverImageDays(state);
  const images = { renderer, revision, scheduleHash, previousRevision, days, groupDays };
  const reuse = new Map();
  for (const [, image] of imageEntries(cached)) {
    if (hasImageChecksum(image) && !damagedImages?.has(image.blob)) reuse.set(image.key, image);
  }
  async function renderImage({ chart, key }) {
    let image = reuse.get(key);
    if (!image) {
      render ??= (await import('./schedule-png.js')).renderSchedulePng;
      const bytes = render(chart);
      if (!validSchedulePng(bytes)) throw new Error('Schedule renderer did not return a PNG');
      image = { key, blob: blobId(bytes), size: bytes.length, sha256: hash(bytes) };
      pngs.set(image.blob, bytes);
      reuse.set(key, image);
    }
    return image;
  }
  for (const [variant, , compare, index] of allVariants) {
    images[variant] = await renderImage(imageInput(state.schedule, images, compare, index));
  }
  if (deliveryPlan) {
    const { basis, history } = deliveryPlan;
    images.deliveryBasis = basis;
    images.deliveryHistory = history;
    images.delivery = { main: {}, today: {}, tomorrow: {} };
    for (const { type, plain, changes, index, baseline, prior } of deliveryInputs(state.schedule, basis, history)) {
      const image = await renderImage(imageInput(state.schedule, images, false, index, prior));
      images.delivery[type][baseline] = deliveryReference(type, plain, changes, image, images);
    }
  }
  const { imageSet, ...prior } = state;
  const next = result.changed ? state : { ...prior, generation: state.generation + 1,
    publishedAt: new Date(Math.max(state.logicalAt, isoMillis(state.publishedAt), at)).toISOString() };
  return { ...result, changed: true, state: { ...next, images }, pngs };
}
