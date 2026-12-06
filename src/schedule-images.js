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
  return images ? variants(images).map(([variant, path]) => [path, images[variant]]) : [];
}

const comparisons = days => Object.fromEntries(Object.entries(days).map(([date, entry]) =>
  [date, { revision: entry.revision, previousRevision: entry.prior?.revision ?? null }]));

function imageReference(path, { blob, size, sha256 }, imageSet) {
  return { path, blob, ...(size !== undefined && { size, sha256 }),
    ...(imageSet && { objectKey: imageObjectKey(imageSet, sha256) }) };
}

export function imageManifest(images, imageSet) {
  const { revision, scheduleHash, renderer, days, prior } = images;
  return { group: IMAGE_GROUP, revision, scheduleHash, renderer, previousRevision: days ? images.previousRevision : prior?.revision ?? null,
    ...Object.fromEntries(groupVariants.map(([variant, path]) => [variant, imageReference(path, images[variant], imageSet)])),
    ...(days && { comparisons: comparisons(days) }) };
}

export function aggregateManifest(images, dates, imageSet) {
  const { revision, scheduleHash, renderer, previousRevision } = images;
  return { revision, scheduleHash, renderer, previousRevision,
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

function imageInput(schedule, images, compare, index) {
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
  const chart = prepareScheduleChart(schedule, { group, date: schedule.dates[index], previous });
  return { chart, key: hash(JSON.stringify([images.renderer, chart])) };
}

export function validImageInputs(schedule, images) {
  // An older renderer's keys remain readable so the next generation can replace them.
  return images.renderer !== rendererFingerprint() || variants(images).every(([variant, , compare, index]) =>
    imageInput(schedule, images, compare, index).key === images[variant].key);
}

export async function withScheduleImages(result, at, { renderer, render, damagedImages } = {}) {
  const { state, previousSchedule } = result;
  const pngs = new Map();
  if (!state.schedule) return { ...result, pngs };
  const { hash: scheduleHash, source: { revision } } = state.schedule;
  renderer ??= rendererFingerprint();
  const cached = state.images ?? result.previousImages;
  if (cached?.groupDays && !damagedImages?.size && cached.renderer === renderer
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
  for (const [variant, , compare, index] of allVariants) {
    const { chart, key } = imageInput(state.schedule, images, compare, index);
    let image = reuse.get(key);
    if (!image) {
      render ??= (await import('./schedule-png.js')).renderSchedulePng;
      const bytes = render(chart);
      if (!validSchedulePng(bytes)) throw new Error('Schedule renderer did not return a PNG');
      image = { key, blob: blobId(bytes), size: bytes.length, sha256: hash(bytes) };
      pngs.set(image.blob, bytes);
      reuse.set(key, image);
    }
    images[variant] = image;
  }
  const { imageSet, ...prior } = state;
  const next = result.changed ? state : { ...prior, generation: state.generation + 1,
    publishedAt: new Date(Math.max(state.logicalAt, isoMillis(state.publishedAt), at)).toISOString() };
  return { ...result, changed: true, state: { ...next, images }, pngs };
}
