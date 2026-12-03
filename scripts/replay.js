import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { validateCheckpoint } from '../src/checkpoint.js';
import { classify } from '../src/emergency.js';
import { history, rows } from '../src/git.js';
import { hash } from '../src/schedule.js';
import { advance, emptyState, FRESH_MS, oid, render } from '../src/state.js';

const [repo, revision = 'a6307a9713492814ac9ad70a6b8cd5b7a5349672'] = process.argv.slice(2);
const start = '4b0701a8beac6460d3d237638d74de11938e3a41';
if (!repo) throw new Error('Usage: npm run replay -- UPSTREAM_GIT [HEAD_SHA]');
const head = execFileSync('git', ['-C', repo, 'rev-parse', '--verify', revision], { encoding: 'utf8' }).trim();
if (!oid(head)) throw new Error('Expected a pinned Git revision');
const changes = history(repo, head, start);
assert.ok(changes, 'History is incomplete or outside the first-parent replay window');
const metadata = [...history(repo, start, null), ...changes];
const expected = JSON.parse(readFileSync(new URL('../test/fixtures/attention.json', import.meta.url)));
const unique = new Map();
const checked = { missing: 0, errors: 0, malformed: 0, mismatchedHashes: 0 };
function* inspect() {
  for (const row of rows(repo, metadata)) {
    const { json } = row;
    const digest = json?.meta?.attentionHash;
    if (json?.regionId !== 'kyiv-region' || json.meta?.schemaVersion !== '1.0.0') checked.malformed++;
    else if (json.lastUpdateStatus?.ok !== true) checked.errors++;
    if (digest == null) checked.missing++;
    else if (typeof json?.attention?.text !== 'string' || hash(json.attention.text) !== digest) checked.mismatchedHashes++;
    else if (!unique.has(digest)) unique.set(digest, row);
    yield row;
  }
}
const now = Date.parse(metadata.at(-1).at);
const full = advance(emptyState(), inspect(), now).state;
const repeat = advance(emptyState(), rows(repo, metadata), now).state;
assert.deepEqual(render(full), render(repeat));
assert.equal(full.cursor, metadata.at(-1).revision);
validateCheckpoint(full);

// The provider confirmed partial restrictions, then had a failed parse and
// repeated the same banner. Only affirmative stabilization closed the episode.
const opening = 'a58e09ad814d2b977b0742cf146550fde1f76b50';
const failed = '83292704a63dfac4e0fcf061ec410350244285e3';
const repeated = 'd6bc3b4bdfba06b852b8d5be60ec520c1ca8cc1b';
const closing = '7486104841175335e6f13d53e3d74e635e89cd70';
const affected = ['boryspil', 'brovary', 'bucha', 'vyshhorod'];
const [openRow, failedRow, repeatRow, closeRow] = [...rows(repo, [opening, failed, repeated, closing]
  .map(revision => metadata.find(row => row.revision === revision)))];
assert.equal(failedRow.json.lastUpdateStatus.ok, false);
assert.equal(repeatRow.json.meta.attentionHash, openRow.json.meta.attentionHash);
assert.deepEqual(full.events.filter(event => event.type === 'emergency' && event.at >= openRow.at && event.at <= closeRow.at)
  .map(event => [event.revision, event.changes]), [
  [opening, affected.map(district => [district, 'normal', 'partial'])],
  [closing, affected.map(district => [district, 'partial', 'normal'])],
]);
const observedEpisode = advance(emptyState(), [openRow], Date.parse(openRow.at)).state;
const expiredEpisode = advance(observedEpisode, [], Date.parse(openRow.at) + FRESH_MS).state;
assert.equal(expiredEpisode.emergency.evidence, 'expired');
const failedEpisode = advance(expiredEpisode, [failedRow], Date.parse(failedRow.at)).state;
assert.equal(failedEpisode.emergency.evidence, 'failed');
const renewedEpisode = advance(failedEpisode, [repeatRow], Date.parse(repeatRow.at)).state;
assert.equal(renewedEpisode.emergency.evidence, 'available');
assert.deepEqual(renewedEpisode.events.filter(event => event.type === 'emergency'),
  observedEpisode.events.filter(event => event.type === 'emergency'));
assert.equal(renewedEpisode.emergency.confirmed.bucha, 'partial');
assert.equal(full.emergency.confirmed.bucha, 'active');
assert.equal(full.emergency.confirmed.vyshhorod, 'active');
assert.deepEqual([...unique.keys()], expected.map(row => row.hash));
for (const entry of expected) {
  const row = unique.get(entry.hash);
  assert.equal(row.revision, entry.sha);
  assert.equal(row.blob, entry.blob);
  assert.equal(row.at, new Date(entry.at).toISOString());
  assert.equal(row.json.attention.text, entry.text);
  assert.deepEqual(Object.values(classify(entry.text, Date.parse(row.at)).districts), entry.expected);
}
// Count the retired prefix as well as the retained ring in the pinned replay.
const firstRetained = full.events[0];
const index = metadata.findIndex(row => row.revision === firstRetained?.revision);
const prefix = index < 0 ? [] : advance(emptyState(), rows(repo, metadata.slice(0, index + 1)), now).state.events
  .filter(event => event.id < firstRetained.id);
const allEvents = [...prefix, ...full.events];
assert.equal(allEvents.length, full.lastId, 'The replay prefix exceeded the retained event window');
const schedule = allEvents.filter(event => event.type === 'schedule').length;
const emergency = allEvents.length - schedule;
const files = render(full);
const sizes = Object.fromEntries(['v1/snapshot.json', 'v1/emergency.json', 'v1/events.json'].map(name =>
  [name, { bytes: Buffer.byteLength(files[name]), gzip: gzipSync(files[name]).length }]));
const groups = Object.entries(files).filter(([name]) => name.includes('/groups/')).map(([, data]) => Buffer.byteLength(data));
console.log(JSON.stringify({ start, head, revisions: metadata.length, uniqueHashes: unique.size, ...checked,
  transitions: full.lastId, schedule, emergency, retained: full.events.length,
  historicalDuplicateActivation: 'suppressed', archivedPayloads: Object.keys(full.payloads).length,
  archiveBytes: Object.values(full.payloads).reduce((sum, value) => sum + Buffer.byteLength(value), 0), sizes, groupBytes: [Math.min(...groups), Math.max(...groups)],
  districts: full.emergency.districts }, null, 2));
