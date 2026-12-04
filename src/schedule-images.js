import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { crc32, inflateSync } from 'node:zlib';
import { prepareScheduleChart } from './schedule-chart.js';
import { hash } from './schedule.js';
import { isoMillis } from './time.js';

export const IMAGE_GROUP = 'GPV6.2';
const PREFIX = `v1/images/${IMAGE_GROUP}`;
export const IMAGE_MANIFEST = PREFIX + '.json';
const paths = { plain: PREFIX + '.png', changes: PREFIX + '-changes.png' };
const signature = Buffer.from('89504e470d0a1a0a', 'hex');
const end = Buffer.from('0000000049454e44ae426082', 'hex');
const require = createRequire(import.meta.url);

export const blobId = bytes => createHash('sha1').update(`blob ${Buffer.byteLength(bytes)}\0`).update(bytes).digest('hex');

export function validSchedulePng(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 57 || bytes.length > 1024 * 1024 || !bytes.subarray(0, 8).equals(signature)
    || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR'
    || bytes[24] !== 8 || bytes[25] !== 6 || bytes[28] !== 0
    || !bytes.subarray(-12).equals(end)) return false;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  const pixels = width * height;
  if (!pixels || pixels > 1_000_000) return false;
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
  return images ? Object.entries(paths).map(([variant, path]) => [path, images[variant]]) : [];
}

export function imageManifest(images) {
  const { revision, scheduleHash, renderer, days, prior, plain, changes } = images;
  return { group: IMAGE_GROUP, revision, scheduleHash, renderer, previousRevision: days ? images.previousRevision : prior?.revision ?? null,
    plain: { path: paths.plain, blob: plain.blob }, changes: { path: paths.changes, blob: changes.blob },
    ...(days && { comparisons: Object.fromEntries(Object.entries(days).map(([date, entry]) =>
      [date, { revision: entry.revision, previousRevision: entry.prior?.revision ?? null }])) }) };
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

export function imageDay(schedule, date) {
  const index = schedule?.dates.indexOf(date) ?? -1;
  if (index < 0) return null;
  const { intervals, complete } = schedule.groups[IMAGE_GROUP];
  return { intervals: intervals[index], complete: complete[index] };
}

export function advanceImageDays(days, before, schedule, revision = schedule.source.revision) {
  return Object.fromEntries(schedule.dates.map(date => {
    const prior = imageDay(before, date);
    const saved = days[date];
    if (saved && isDeepStrictEqual(prior, imageDay(schedule, date))) return [date, saved];
    return [date, { revision, prior: prior && { revision: saved ? saved.revision : before.source.revision, ...prior } }];
  }));
}

export function imageDaysFromHistory(schedules, clipped = false, before = null) {
  let days = before ? advanceImageDays({}, null, before) : {};
  for (const schedule of schedules) {
    days = advanceImageDays(days, before, schedule, clipped ? null : schedule.source.revision);
    before = schedule;
    clipped = false;
  }
  return days;
}

export function recoverImageDays(state) {
  if (!state.schedule) return {};
  const schedules = state.events.filter(event => event.type === 'schedule')
    .map(event => JSON.parse(state.payloads[event.payload]));
  const prior = state.images?.prior;
  const before = schedules.length < 2 && prior
    ? { dates: prior.dates, source: { revision: prior.revision }, groups: { [IMAGE_GROUP]: prior } } : null;
  return imageDaysFromHistory(schedules.length ? schedules : [state.schedule], false, before);
}

function imageInput(schedule, images, variant) {
  let previous = null;
  if (variant === 'changes') {
    const { days, prior } = images;
    if (days) {
      const baselines = schedule.dates.map(date => days[date].prior);
      previous = { dates: schedule.dates, groups: { [IMAGE_GROUP]: {
        intervals: baselines.map(day => day?.intervals ?? null),
        complete: baselines.map(day => day?.complete ?? false),
      } } };
    } else if (prior) {
      previous = { dates: prior.dates, groups: { [IMAGE_GROUP]: prior } };
    }
  }
  const chart = prepareScheduleChart(schedule, { group: IMAGE_GROUP, previous });
  return { chart, key: hash(JSON.stringify([images.renderer, chart])) };
}

export function validImageInputs(schedule, images) {
  // An older renderer's keys remain readable so the next generation can replace them.
  return images.renderer !== rendererFingerprint() || Object.keys(paths).every(variant =>
    imageInput(schedule, images, variant).key === images[variant].key);
}

export async function withScheduleImages(result, at, { renderer, render, damagedImages } = {}) {
  const { state, previousSchedule } = result;
  const pngs = new Map();
  if (!state.schedule) return { ...result, pngs };
  const { hash: scheduleHash, source: { revision } } = state.schedule;
  renderer ??= rendererFingerprint();
  const cached = state.images ?? result.previousImages;
  if (cached?.days && !damagedImages?.size && cached.renderer === renderer
    && cached.revision === revision && cached.scheduleHash === scheduleHash) {
    return { ...result, pngs };
  }

  const previousRevision = previousSchedule !== undefined ? previousSchedule?.source.revision ?? null
    : cached?.days ? cached.previousRevision : cached?.prior?.revision ?? retainedImagePrior(state)?.revision ?? null;
  const days = result.imageDays ?? cached?.days ?? recoverImageDays(state);
  const images = { renderer, revision, scheduleHash, previousRevision, days };
  const reuse = new Map();
  if (cached?.days) {
    for (const [, { key, blob }] of imageEntries(cached)) {
      if (!damagedImages?.has(blob)) reuse.set(key, blob);
    }
  }
  for (const variant of Object.keys(paths)) {
    const { chart, key } = imageInput(state.schedule, images, variant);
    let blob = reuse.get(key);
    if (!blob) {
      render ??= (await import('./schedule-png.js')).renderSchedulePng;
      const bytes = render(chart);
      if (!validSchedulePng(bytes)) throw new Error('Schedule renderer did not return a PNG');
      blob = blobId(bytes);
      pngs.set(blob, bytes);
      reuse.set(key, blob);
    }
    images[variant] = { key, blob };
  }
  const next = result.changed ? state : { ...state, generation: state.generation + 1,
    publishedAt: new Date(Math.max(state.logicalAt, isoMillis(state.publishedAt), at)).toISOString() };
  return { ...result, changed: true, state: { ...next, images }, pngs };
}
