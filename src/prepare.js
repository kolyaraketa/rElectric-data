import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { archivedScheduleReader, checkImageBudget, fetchHistory, history, publish, readPublication, rows } from './git.js';
import { readDeliveryReceipts, resolveDeliveryPlan } from './delivery-receipts.js';
import { r2ImageUploader } from './image-storage.js';
import { imageEntries, withScheduleImages } from './schedule-images.js';
import { advance, emptyState, render } from './state.js';
import { isoMillis } from './time.js';

function describe(result, head, files) {
  const imageObjects = checkImageBudget(files, imageEntries(result.state.images));
  console.log(JSON.stringify({ head, checkpoint: result.state.cursor, changed: result.changed, imageObjects,
    streamId: result.state.streamId, generation: result.state.generation, publishedAt: result.state.publishedAt,
    lastEventId: result.state.lastId, snapshotBytes: Buffer.byteLength(files['v1/snapshot.json']),
    emergency: result.state.emergency?.districts ?? null }));
}

const [mode, reference, revision, output, clock] = process.argv.slice(2);
if (mode === 'local' && reference && revision && output) {
  const now = clock == null ? Date.now() : isoMillis(clock);
  if (now == null) throw new Error('Expected a UTC ISO timestamp');
  const result = await withScheduleImages(advance(emptyState(), rows(reference, history(reference, revision, null)), now), now);
  const files = render(result.state);
  for (const [path, { blob }] of imageEntries(result.state.images)) files[path] = result.pngs.get(blob);
  mkdirSync(output);
  for (const [path, bytes] of Object.entries(files)) {
    const dest = join(output, path);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, bytes, { flag: 'wx' });
  }
  describe(result, revision, files);
} else if ((mode === 'preview' || mode === 'publish') && reference == null) {
  if (mode === 'publish' && (process.env.GITHUB_ACTIONS !== 'true'
    || process.env.GITHUB_REPOSITORY !== 'kolyaraketa/rElectric-data'
    || process.env.DATA_PUBLICATION_ENABLED !== 'true')) throw new Error('Publication is disabled');
  const repo = process.cwd();
  const { base, state, damagedImages } = readPublication(repo);
  if (mode === 'publish' && !base && process.env.ALLOW_DATA_BOOTSTRAP !== 'true') {
    throw new Error('Publication bootstrap requires explicit manual dispatch');
  }
  const work = mkdtempSync(join(tmpdir(), 'prepared-upstream-'));
  try {
    // Expire silence only through the start of the pinned-head read.
    const timerHorizon = Date.now();
    const { head, metadata } = fetchHistory(work, state.cursor);
    const updated = advance(state, rows(work, metadata), Date.now(), timerHorizon);
    const schedule = updated.state.schedule;
    let deliveryPlan = null;
    const deliveryMode = process.env.SCHEDULE_DIFF_DELIVERY_ENABLED ?? '';
    if (!['', 'false', 'true'].includes(deliveryMode)) throw new Error('Invalid schedule diff delivery mode');
    if (schedule && deliveryMode === 'true') {
      const receipts = await readDeliveryReceipts(schedule.dates, process.env);
      const cached = state.images?.deliveryBasis ? state.images.deliveryHistory : [];
      const known = [...cached, ...state.events.filter(event => event.type === 'schedule')
        .map(event => JSON.parse(state.payloads[event.payload]))];
      deliveryPlan = await resolveDeliveryPlan(schedule, state.schedule, receipts, known,
        archivedScheduleReader(repo, work, state.streamId));
    }
    const result = await withScheduleImages(updated, timerHorizon, { damagedImages, deliveryPlan });
    const files = render(result.state);
    describe(result, head, files);
    if (mode === 'publish' && (result.changed || result.state.images && !state.imageSet)) {
      const candidate = result.changed ? result.state : { ...result.state, generation: state.generation + 1,
        publishedAt: new Date(Math.max(state.logicalAt, Date.parse(state.publishedAt), timerHorizon)).toISOString() };
      console.log('Published ' + publish(repo, base, candidate, result.pngs, r2ImageUploader(process.env)));
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
} else {
  throw new Error('Usage: node src/prepare.js preview | publish | local UPSTREAM_GIT SHA NEW_OUTPUT_DIR [UTC_ISO_TIME]');
}
