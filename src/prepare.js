import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { archivedScheduleReader, checkImageBudget, fetchHistory, history, publish, publishAddressClock, readPublication, rows } from './git.js';
import { readDeliveryReceipts, resolveDeliveryPlan } from './delivery-receipts.js';
import { r2ImageUploader } from './image-storage.js';
import { imageEntries, withScheduleImages } from './schedule-images.js';
import { advance, emptyState, render } from './state.js';
import { isoMillis } from './time.js';
import { withAddress } from './address.js';
import { readRegionalUpdates } from './regional-updates.js';
import { reportAddress } from './address-diagnostics.js';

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
  const { REGIONAL_BOT_TOKEN, DTEK_CHANNEL_ID, UKRENERGO_CHANNEL_ID } = process.env;
  delete process.env.REGIONAL_BOT_TOKEN;
  const repo = process.cwd();
  const publication = readPublication(repo);
  const { base, state, damagedImages } = publication;
  if (mode === 'publish' && !base && process.env.ALLOW_DATA_BOOTSTRAP !== 'true') {
    throw new Error('Publication bootstrap requires explicit manual dispatch');
  }
  const work = mkdtempSync(join(tmpdir(), 'prepared-upstream-'));
  try {
    const updates = mode === 'publish'
      ? await readRegionalUpdates({ REGIONAL_BOT_TOKEN, DTEK_CHANNEL_ID, UKRENERGO_CHANNEL_ID }) : {};
    // Expire silence only through the start of the pinned-head read.
    const timerHorizon = Date.now();
    const { head, metadata } = fetchHistory(work, state.cursor);
    const regional = advance(state, rows(work, metadata), Date.now(), timerHorizon, updates.announcements);
    const schedule = regional.state.schedule;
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
    // A delivery-plan change or image repair must absorb any pending address clock.
    const prepared = await withScheduleImages(regional, timerHorizon, { damagedImages, deliveryPlan });
    if (!prepared.changed && prepared.state.images && !state.imageSet) {
      prepared.changed = true;
      prepared.state = { ...prepared.state, generation: state.generation + 1,
        publishedAt: new Date(Math.max(state.logicalAt, Date.parse(state.publishedAt), timerHorizon)).toISOString() };
    }
    const diagnostic = {};
    const result = withAddress(state, prepared, mode === 'publish' ? process.env.DTEK_OBSERVATION : null,
      timerHorizon, publication.clock?.updated, diagnostic);
    if (mode === 'publish') reportAddress('publish', diagnostic);
    const files = render(result.state);
    describe(result, head, files);
    if (mode === 'publish' && result.changed) {
      console.log('Published ' + publish(repo, base, result.state, result.pngs, r2ImageUploader(process.env), publication.clock));
    } else if (mode === 'publish' && result.clockUpdate) {
      publishAddressClock(repo, publication, result.clockUpdate, timerHorizon, r2ImageUploader(process.env));
    }
    await updates.acknowledge?.();
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
} else {
  throw new Error('Usage: node src/prepare.js preview | publish | local UPSTREAM_GIT SHA NEW_OUTPUT_DIR [UTC_ISO_TIME]');
}
