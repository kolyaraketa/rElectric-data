import { hash } from './schedule.js';
import { imageObjectKey, verifyImageBytes } from './image-storage.js';
import { randomUUID } from 'node:crypto';
import { AGGREGATE_MANIFEST, IMAGE_MANIFEST, MAX_IMAGE_OBJECTS, blobId, hasImageChecksum, imageEntries, validSchedulePng } from './schedule-images.js';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { REGION, advance, emptyState, oid, render } from './state.js';
import { validAddress } from './address.js';
import { digestAt, validAddressCheckpoint, validateCheckpoint } from './checkpoint.js';

export const UPSTREAM = 'https://github.com/uapowerguardkit/outage-data-ua.git';
export const SOURCE_PATH = 'data/kyiv-region.json';
export const DATA_REF = 'refs/heads/prepared-data-v1';
export const GUARD_REF = 'refs/heads/prepared-data-v1-guard';
const CLOCK_REFS = ['refs/heads/address-clock-v1', 'refs/heads/address-clock-v1-guard'];
export const MAX_HISTORY = 4096;
const MAX_BLOB = 1024 * 1024;
const INITIAL_COMMIT = '4d06de4f01065776bbe0d81cdf14aec905b5348c';
const COMPACT_BRIDGE = {
  before: 'bd0ab438e9601d51cb2cddcc957518b3c8bc37e3',
  after: '7e0365797f0f03343b52e4071dc54b0bd6eb4f4e',
  blob: '5188ebdd58ddd341b52def10de54d46434a0a54b',
};
const RECOVERY_PATHS = [SOURCE_PATH, `:(exclude,glob)${SOURCE_PATH}/**`];

function git(repo, args, { input, env, binary = false, timeout = 65_000, maxBuffer = 20 * MAX_BLOB } = {}) {
  const { SCHEDULE_D1_READ_TOKEN: _, ...gitEnv } = process.env;
  const result = spawnSync('git', ['-C', repo, ...args], {
    input, env: { ...gitEnv, GIT_TERMINAL_PROMPT: '0', ...env },
    encoding: binary ? null : 'utf8', timeout, maxBuffer,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = args[0] === 'push' ? result.stdout : '';
    throw new Error(`git ${args[0]} failed: ${String(result.stderr).trim()} ${detail}`.trim());
  }
  return binary ? result.stdout : result.stdout.trimEnd();
}

function sourceBlob(repo, revision, options) {
  const [mode, , blob] = git(repo, ['ls-tree', revision, '--', SOURCE_PATH], options).split(/\s+/);
  return mode === '100644' || mode === '100755' ? blob : null;
}

function firstParents(repo, head, limit = MAX_HISTORY, options) {
  return git(repo, ['rev-list', '--first-parent', `--max-count=${limit}`, head], options).split('\n');
}

// null signals that the cursor cannot be proven to belong to this first-parent view.
export function history(repo, head, cursor, limit = MAX_HISTORY) {
  if (!oid(head) || (cursor != null && !oid(cursor))) throw new Error('Expected immutable Git revisions');
  if (cursor == null) {
    const blob = sourceBlob(repo, head);
    return [utcRow({ revision: head, at: git(repo, ['show', '-s', '--format=%cI', head]), blob })];
  }
  if (head === cursor) return [];
  if (!firstParents(repo, head, limit).includes(cursor)) return null;
  return replayRange(repo, head, cursor);
}

function replayRange(repo, head, cursor, paths = [SOURCE_PATH], options) {
  const log = git(repo, ['log', '--first-parent', '--diff-merges=first-parent', '--reverse', '--no-renames',
    '--format=%H %cI', '--raw', '--no-abbrev', `${cursor}..${head}`, '--', ...paths], options);
  const result = [];
  let row;
  for (const line of log.split('\n').filter(Boolean)) {
    if (line.startsWith(':')) {
      const [, mode, , blob, status] = line.split(/\s+/);
      if (!row || !oid(blob) || !['A', 'D', 'M', 'T'].includes(status)) throw new Error('Invalid upstream history record');
      result.push(utcRow({ ...row, blob: mode === '100644' || mode === '100755' ? blob : null }));
      row = null;
    } else {
      const [revision, at] = line.split(' ');
      row = { revision, at };
    }
  }
  return result;
}

function utcRow(row) {
  return { ...row, at: new Date(row.at).toISOString() };
}

export function warmBlobs(repo, metadata) {
  const ids = [...new Set(metadata.map(row => row.blob).filter(blob => blob != null))];
  if (!ids.length) return;
  if (!ids.every(oid)) throw new Error('Invalid source object ID');
  const objects = git(repo, ['cat-file', '--batch-check'], {
    input: ids.join('\n') + '\n', env: { GIT_NO_LAZY_FETCH: '1' },
  }).split('\n');
  const missing = objects.filter(line => line.endsWith(' missing')).map(line => line.split(' ')[0]);
  if (missing.length) git(repo, ['-c', 'fetch.negotiationAlgorithm=noop', 'fetch', '--quiet',
    '--no-tags', '--no-write-fetch-head', '--recurse-submodules=no', '--filter=blob:none', '--stdin', 'origin'],
    { input: missing.join('\n') + '\n' });
}

export function* rows(repo, metadata) {
  // At most 16 MiB of upstream input per subprocess even for max-size source blobs.
  for (let offset = 0; offset < metadata.length; offset += 16) {
    const batch = metadata.slice(offset, offset + 16);
    const blobs = batch.filter(row => row.blob != null);
    const env = { GIT_NO_LAZY_FETCH: '1' };
    const ids = [...new Set(blobs.map(row => row.blob))];
    const input = ids.map(id => id + '\n').join('');
    const types = ids.length ? git(repo, ['cat-file', '--batch-check'], { input, env }).split('\n') : [];
    const oversized = new Set();
    if (types.length !== ids.length || types.some((line, i) => {
      const [id, type, size] = line.split(' ');
      if (Number(size) > MAX_BLOB) oversized.add(id);
      return id !== ids[i] || type !== 'blob' || !/^\d+$/.test(size);
    })) throw new Error('Missing regional Git object');
    const requested = blobs.filter(row => !oversized.has(row.blob)).map(row => row.blob + '\n').join('');
    const bytes = requested ? git(repo, ['cat-file', '--batch'], { input: requested, binary: true, env }) : Buffer.alloc(0);
    let position = 0;
    for (const row of batch) {
      let json = null;
      if (row.blob != null && !oversized.has(row.blob)) {
        const end = bytes.indexOf(10, position);
        const [id, type, size] = bytes.toString('ascii', position, end).split(' ');
        const next = end + 1 + Number(size);
        if (end < 0 || id !== row.blob || type !== 'blob' || bytes[next] !== 10) throw new Error('Invalid Git blob frame');
        try {
          json = JSON.parse(bytes.toString('utf8', end + 1, next));
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
        }
        position = next + 1;
      }
      yield { ...row, json };
    }
  }
}

export function recoverHistory(repo, head, cursor, { initial = INITIAL_COMMIT, compact = COMPACT_BRIDGE, fetchPrevious } = {}) {
  if (!oid(head) || !oid(cursor)) throw new Error('Expected immutable Git revisions');
  const newer = [];
  const boundaries = [];
  const seen = new Set([head]);
  let tip = head;
  let remaining = MAX_HISTORY;
  let metadata;
  for (;;) {
    const ancestry = firstParents(repo, tip, remaining + 1);
    // Every squash retains the initial commit. The pinned old tip proves the original path to it.
    if (ancestry.includes(cursor) && (cursor !== initial || tip === initial || ancestry.includes(compact.before))) {
      metadata = [...replayRange(repo, tip, cursor, RECOVERY_PATHS), ...newer.reverse().flat()];
      break;
    }
    const anchor = ancestry.at(-2);
    if (!anchor || ancestry.at(-1) !== initial) {
      throw new Error(`Cannot establish upstream first-parent continuity within the ${MAX_HISTORY}-commit recovery budget`);
    }
    const [parent, tree, ...message] = git(repo, ['log', '-1', '--format=%P%n%T%n%B', anchor]).split('\n');
    const legacy = anchor === compact.after;
    const previous = legacy ? compact.before : /^chore: squash main to its initial commit\n\nPrevious main: ([0-9a-f]{40})$/
      .exec(message.join('\n'))?.[1];
    if (parent !== initial || !oid(previous) || seen.has(previous) || ancestry.includes(previous)) {
      throw new Error('Cannot establish upstream first-parent continuity');
    }

    // Charge the replacement commit, while replaying its observation from the previous history.
    remaining -= ancestry.length - 1;
    newer.push(replayRange(repo, tip, anchor, RECOVERY_PATHS));
    fetchPrevious?.(previous, remaining + 1);
    const [revision, previousTree] = git(repo, ['log', '-1', '--format=%H %T', previous]).split(' ');
    if (revision !== previous || (!legacy && previousTree !== tree)) throw new Error('Invalid upstream squash tree');
    const blob = sourceBlob(repo, anchor);
    if (legacy && (blob !== compact.blob || sourceBlob(repo, previous) !== compact.blob)) {
      throw new Error('Invalid upstream compact-history boundary');
    }
    if (blob) boundaries.push({ blob });

    seen.add(previous);
    tip = previous;
  }
  if (fetchPrevious) warmBlobs(repo, [...metadata, ...boundaries]);
  for (const blob of new Set(boundaries.map(row => row.blob))) {
    const [type, size] = git(repo, ['cat-file', '--batch-check=%(objecttype) %(objectsize)'], {
      input: blob + '\n', env: { GIT_NO_LAZY_FETCH: '1' },
    }).split(' ');
    if (type !== 'blob' || !/^\d+$/.test(size) || Number(size) <= MAX_BLOB && damagedBlobs(repo, new Set([blob])).size) {
      throw new Error('Missing or damaged upstream boundary blob');
    }
  }
  return metadata;
}

export function fetchHistory(repo, cursor, upstream = UPSTREAM, { initial = INITIAL_COMMIT, compact = COMPACT_BRIDGE } = {}) {
  git(repo, ['init', '-q']);
  git(repo, ['remote', 'add', 'origin', upstream]);
  git(repo, ['config', 'remote.origin.promisor', 'true']);
  git(repo, ['config', 'remote.origin.partialclonefilter', 'blob:none']);
  let head;
  for (const depth of [32, 512, MAX_HISTORY]) {
    git(repo, ['fetch', '--quiet', '--no-tags', '--filter=blob:none', `--depth=${depth}`,
      'origin', head ?? 'refs/heads/main']);
    head ??= git(repo, ['rev-parse', 'FETCH_HEAD']);
    if (cursor === initial && head !== cursor) {
      if (firstParents(repo, head).includes(initial)) break;
      continue;
    }
    const metadata = history(repo, head, cursor);
    if (metadata) {
      warmBlobs(repo, metadata);
      return { head, metadata };
    }
  }
  const ancestry = firstParents(repo, head);
  if (ancestry.length === MAX_HISTORY && ancestry.at(-1) !== initial) {
    // The oldest replayable commit needs one more slot for its cursor or shared initial parent.
    git(repo, ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--filter=blob:none', `--depth=${MAX_HISTORY + 1}`,
      'origin', head]);
  }
  const metadata = recoverHistory(repo, head, cursor, { initial, compact, fetchPrevious(previous, depth) {
    git(repo, ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--filter=blob:none', `--depth=${depth}`,
      'origin', previous]);
  } });
  return { head, metadata };
}

export function archivedScheduleReader(repo, upstreamRepo, streamId) {
  const deadline = performance.now() + 35_000;
  function remaining() {
    const ms = Math.floor(deadline - performance.now());
    if (ms < 1) throw new Error('Historical schedule lookup deadline exceeded');
    return Math.min(ms, 10_000);
  }
  function read(dir, revision, path, maxBuffer) {
    const show = () => git(dir, ['show', `${revision}:${path}`], { timeout: remaining(), maxBuffer });
    try {
      return show();
    } catch {
      git(dir, ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--depth=1', 'origin', revision],
        { timeout: remaining() });
      return show();
    }
  }
  function logicalClock(row) {
    function rootOfHistory() {
      const ancestry = firstParents(upstreamRepo, row.revision, MAX_HISTORY + 1, { timeout: remaining() });
      if (ancestry.length > MAX_HISTORY) throw new Error('Historical schedule clock exceeds replay budget');
      const root = ancestry.at(-1);
      const [header] = git(upstreamRepo, ['cat-file', 'commit', root],
        { timeout: remaining(), maxBuffer: MAX_BLOB }).split('\n\n', 1);
      // The raw parent header distinguishes a shallow boundary from a root.
      return /^parent /m.test(header) ? null : root;
    }

    let root = rootOfHistory();
    if (!root) {
      git(upstreamRepo, ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--filter=blob:none',
        `--depth=${MAX_HISTORY}`, 'origin', row.revision], { timeout: remaining() });
      root = rootOfHistory();
      if (!root) throw new Error('Incomplete first-parent history for historical schedule clock');
    }
    const at = Date.parse(row.at);
    if (root === row.revision) return at;
    const rootAt = Date.parse(git(upstreamRepo, ['show', '-s', '--format=%cI', root], { timeout: remaining() }));
    const observations = replayRange(upstreamRepo, row.revision, root, [SOURCE_PATH], { timeout: remaining() });
    return observations.reduce((latest, observation) => Math.max(latest, Date.parse(observation.at)), Math.max(at, rootAt));
  }
  return ({ revision, prepared_commit: commit }) => {
    if (!oid(revision) || !oid(commit)) throw new Error('Invalid historical schedule source identity');
    let archived;
    try {
      archived = read(repo, commit, 'v1/snapshot.json', 32 * 1024);
    } catch {
      // The upstream object can survive GitHub retention of detached prepared generations.
      try {
        const json = JSON.parse(read(upstreamRepo, revision, SOURCE_PATH, MAX_BLOB));
        const row = utcRow({ revision, blob: sourceBlob(upstreamRepo, revision, { timeout: remaining() }), json,
          at: git(upstreamRepo, ['show', '-s', '--format=%cI', revision], { timeout: remaining() }) });
        if (!row.blob) throw new Error();
        // Normal replay carries the maximum observation time forward before validating the pinned input.
        const state = emptyState(streamId);
        state.logicalAt = logicalClock(row);
        const schedule = advance(state, [row], state.logicalAt).state.schedule;
        if (!schedule) throw new Error();
        return schedule;
      } catch {
        throw new Error(`Historical schedule baseline ${revision} unavailable from prepared and upstream archives`);
      }
    }
    const snapshot = JSON.parse(archived);
    if (snapshot.version !== 1 || snapshot.region !== REGION || snapshot.timezone !== 'Europe/Kyiv'
      || snapshot.streamId !== streamId) throw new Error('Invalid historical prepared schedule stream');
    return snapshot.schedule;
  };
}

function publicationRefs(repo) {
  const args = ['ls-remote', '--refs', 'origin', DATA_REF, GUARD_REF];
  let listing, unavailable = false;
  try {
    listing = git(repo, [...args, ...CLOCK_REFS], { timeout: 15_000 });
  } catch {
    unavailable = true;
    listing = git(repo, args);
  }
  const refs = new Map(listing.split('\n').map(line => line.split('\t').reverse()));
  const base = refs.get(DATA_REF) ?? '';
  if (base && !oid(base) || (refs.get(GUARD_REF) ?? '') !== base) {
    throw new Error('Publication refs disagree; recover from the guarded checkpoint');
  }
  const clock = refs.get(CLOCK_REFS[0]) ?? '';
  if (unavailable || (refs.get(CLOCK_REFS[1]) ?? '') !== clock || clock && !oid(clock)) return { base, clock: null };
  return { base, clock };
}

function commitIdentity(stamp) {
  return { GIT_AUTHOR_DATE: stamp, GIT_COMMITTER_DATE: stamp,
    GIT_AUTHOR_NAME: 'rElectric Data', GIT_AUTHOR_EMAIL: 'actions@users.noreply.github.com',
    GIT_COMMITTER_NAME: 'rElectric Data', GIT_COMMITTER_EMAIL: 'actions@users.noreply.github.com' };
}

function pushPublication(repo, base, clock, commit, nextClock) {
  const updates = [];
  if (commit !== base) for (const ref of [DATA_REF, GUARD_REF]) updates.push([ref, base, commit]);
  if (nextClock) for (const ref of CLOCK_REFS) updates.push([ref, clock, nextClock]);
  try {
    git(repo, ['push', '--atomic', '--porcelain',
      ...updates.map(([ref, old]) => '--force-with-lease=' + ref + ':' + old),
      'origin', ...updates.map(([ref, , next]) => next + ':' + ref)], nextClock ? { timeout: 20_000 } : {});
    return true;
  } catch (error) {
    // A lost acknowledgement succeeds only for the exact transaction.
    let actual;
    try { actual = publicationRefs(repo); } catch { /* Preserve the push error. */ }
    if (actual?.base === commit && (!nextClock || actual.clock === nextClock)) return true;
    // The public lease still fences a retry without the optional clock transaction.
    if (nextClock && actual?.base === base && (commit !== base || actual.clock === clock || !actual.clock)) return false;
    throw error;
  }
}

function validClockUpdate(address, updated) {
  return !!address && Number.isSafeInteger(updated) && updated % 60_000 === 0
    && updated > address.updated && updated <= Date.now();
}

export function publishAddressClock(repo, { base, state, clock }, updated, now = updated, uploadImage) {
  if (state.addressClock !== true || !oid(base) || !oid(clock?.ref) || updated <= clock.updated
    || !validClockUpdate(state.emergency.address, updated)) throw new Error('Invalid address clock advance');
  // Reuse the immutable tree and parent only the current publication. History stays bounded.
  const next = git(repo, ['commit-tree', base + '^{tree}', '-p', base, '-m', 'Address clock ' + updated],
    { env: commitIdentity(new Date(updated).toISOString()) });
  if (pushPublication(repo, base, clock.ref, base, next)) return next;
  // Fence the unpersisted time before accepting a later clearance.
  const publishedAt = new Date(Math.max(now, updated, Date.parse(state.publishedAt))).toISOString();
  return publish(repo, base, { ...state, generation: state.generation + 1, publishedAt }, undefined, uploadImage, { updated: null });
}

function holdAddress(state, previous, base) {
  console.warn('DTEK address monitoring suspended. Check the address checkpoint and clock refs.');
  const held = { ...state, emergency: { ...state.emergency } };
  delete held.emergency.address;
  delete held.addressClock;
  const saved = previous?.emergency?.address;
  if (saved && validAddress(saved, previous.generation, Date.parse(previous.publishedAt))) {
    held.emergency.address = { ...saved, supported: false };
  }
  // Keep the last public anchor across subsequent schedule generations. Never recreate a lost clock.
  if (state === previous || previous?.addressClock !== undefined || saved !== undefined) {
    held.addressClock = oid(previous.addressClock) ? previous.addressClock : base;
  }
  return held;
}

function readCheckpoint(repo, base) {
  const bytes = git(repo, ['show', `${base}:checkpoint.json`]);
  let state;
  try {
    state = JSON.parse(bytes);
  } catch {
    throw new Error('Invalid publication checkpoint');
  }
  const original = state;
  const invalid = state?.emergency && !validAddressCheckpoint(state);
  if (invalid) state = holdAddress(state, state, base);
  validateCheckpoint(state);
  const { damagedImages, addressMismatch } = verifyPublicationTree(repo, base, original);
  if (addressMismatch && !invalid) state = holdAddress(state, state, base);
  return { state, damagedImages, invalid: invalid || addressMismatch };
}

function damagedBlobs(repo, ids) {
  if (!ids.size) return new Set();
  // The Git helper bounds stdout. Each PNG can use up to one MiB.
  if (ids.size > 16) {
    const list = Array.from(ids);
    const damaged = new Set();
    for (let i = 0; i < list.length; i += 16) {
      for (const id of damagedBlobs(repo, new Set(list.slice(i, i + 16)))) damaged.add(id);
    }
    return damaged;
  }
  let bytes;
  try {
    bytes = git(repo, ['cat-file', '--batch'], { input: [...ids].join('\n') + '\n', binary: true,
      env: { GIT_NO_LAZY_FETCH: '1' } });
  } catch {
    return ids;
  }
  let offset = 0;
  const damaged = new Set();
  for (const id of ids) {
    const end = bytes.indexOf(10, offset);
    if (end < 0) return ids;
    const [object, type, size] = bytes.toString('ascii', offset, end).split(' ');
    offset = end + 1;
    if (object === id && type === 'missing') {
      damaged.add(id);
      continue;
    }
    const next = offset + Number(size);
    if (object !== id || type !== 'blob' || !/^\d+$/.test(size) || bytes[next] !== 10) return ids;
    if (blobId(bytes.subarray(offset, next)) !== id) damaged.add(id);
    offset = next + 1;
  }
  return damaged;
}

function verifyPublicationTree(repo, base, state) {
  let addressMismatch = false;
  const files = render(state);
  const expected = new Map(Object.entries(files).map(([path, bytes]) => [path, blobId(bytes)]));
  const images = new Map(imageEntries(state.images).map(([path, image]) => [path, image.blob]));
  const confirmed = new Set();
  const damaged = new Set();
  for (const line of git(repo, ['ls-tree', '-r', base]).split('\n')) {
    const [fields, path] = line.split('\t');
    const [mode, type, blob] = fields.split(' ');
    const regular = mode === '100644' && type === 'blob';
    if (images.has(path)) {
      const wanted = images.get(path);
      if (regular && wanted === blob) confirmed.add(blob);
      else damaged.add(wanted);
      images.delete(path);
    } else {
      if (!regular || expected.get(path) !== blob) {
        if (!regular || !['v1/snapshot.json', 'v1/emergency.json'].includes(path)
          || !onlyAddressDiffers(repo, blob, files[path], path)) throw new Error('Publication tree disagrees with its checkpoint');
        addressMismatch = true;
      }
      expected.delete(path);
    }
  }
  if (expected.size) throw new Error('Publication tree disagrees with its checkpoint');
  const damagedImages = new Set([...damaged, ...images.values(), ...damagedBlobs(repo, confirmed)]);
  return { damagedImages, addressMismatch };
}

function onlyAddressDiffers(repo, blob, expected, path) {
  try {
    const raw = git(repo, ['cat-file', 'blob', blob], { maxBuffer: 32 * 1024, binary: true });
    const actual = JSON.parse(raw);
    const wanted = JSON.parse(expected);
    if (JSON.stringify(actual) + '\n' !== raw.toString()) return false;
    for (const doc of [actual, wanted]) delete (path === 'v1/snapshot.json' ? doc.emergency : doc).address;
    return JSON.stringify(actual) === JSON.stringify(wanted);
  } catch {
    return false;
  }
}

function readClock(repo, base, ref, state) {
  if (!state.addressClock && ref === '') return undefined;
  const anchor = oid(state.addressClock) ? state.addressClock : base;
  const address = state.emergency.address;
  if (state.addressClock && address && ref) {
    if (ref === anchor) return { ref, updated: address.updated };
    try {
      const message = git(repo, ['show', '-s', '--no-notes', '--format=%T%n%P%n%B', ref]);
      const match = /^([0-9a-f]{40})\n([0-9a-f]{40})\nAddress clock (\d{13})$/.exec(message);
      if (match && match[2] === anchor && match[1] === git(repo, ['rev-parse', anchor + '^{tree}'])
        && validClockUpdate(address, Number(match[3]))) return { ref, updated: Number(match[3]) };
    } catch { /* The optional clock object may be inaccessible. */ }
  }
  console.warn('DTEK address clock unavailable. Address transitions disabled.');
  return { updated: null };
}

export function readPublication(repo) {
  let { base, clock: ref } = publicationRefs(repo);
  if (!base) return { base, state: emptyState(randomUUID()), damagedImages: new Set(),
    clock: ref === '' ? undefined : { updated: null } };
  const args = ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', 'origin', base];
  try {
    if (ref && ref !== base) {
      try { git(repo, [...args, ref], { timeout: 15_000 }); }
      catch {
        ref = null;
        git(repo, args);
      }
    } else git(repo, args);
  } catch (cause) {
    throw new Error(`Cannot fetch guarded publication ${base} from origin. Verify origin and retry from a clean checkout. `
      + 'If remote objects are missing, ask the repository administrator to restore the exact objects from a verified copy '
      + 'or contact GitHub Support. Keep both publication refs in place.', { cause });
  }
  const { state, damagedImages, invalid } = readCheckpoint(repo, base);
  const clock = invalid ? { updated: null } : readClock(repo, base, ref, state);
  return { base, state, clock, damagedImages };
}

export function checkImageBudget(files, images) {
  const count = new Set(images.map(([, image]) => image.sha256 ?? image.blob)).size;
  if (count > MAX_IMAGE_OBJECTS) throw new Error('Schedule image capacity exceeded');
  for (const [path, body] of Object.entries(files)) {
    const limit = path === IMAGE_MANIFEST ? 4096 : path === AGGREGATE_MANIFEST ? 16 * 1024
      : path.startsWith('v1/images/delivery/main/') ? 1024 : Infinity;
    if (limit !== Infinity && Buffer.byteLength(body) > limit) throw new Error(`Schedule image manifest capacity exceeded for ${path}`);
  }
  return count;
}

export function publish(repo, base, state, pngs = new Map(), uploadImage, clock) {
  if (uploadImage && state.images) state = { ...state, imageSet: `${Date.parse(state.publishedAt)}/${randomUUID()}` };
  if (state.schedule && !state.images) throw new Error('Missing schedule PNGs');
  let previous;
  let damaged;
  if (base !== '') {
    if (!oid(base)) throw new Error('Invalid publication base');
    const prior = readCheckpoint(repo, base);
    previous = prior.state;
    damaged = prior.damagedImages;
    if (prior.invalid) clock = { updated: null };
  }
  const address = state.emergency?.address;
  if (!validAddressCheckpoint(state) || clock?.updated === null || previous?.addressClock && (
    state.addressClock !== true || !oid(clock?.ref) || !Number.isSafeInteger(clock.updated)
    || !previous.emergency.address || address.updated < clock.updated
    || address.updated === clock.updated && address.kind !== previous.emergency.address.kind
    || oid(previous.addressClock) && address.updated <= Date.parse(previous.publishedAt))) {
    state = holdAddress(state, previous, base);
  }
  validateCheckpoint(state);
  if (previous) {
    const anchor = digestAt({ ...state, firstId: state.events[0]?.id ?? null }, previous.lastId);
    if (state.streamId !== previous.streamId || state.generation !== previous.generation + 1
      || state.lastId < previous.lastId || state.logicalAt < previous.logicalAt
      || state.publishedAt < previous.publishedAt || anchor != null && anchor !== previous.lastDigest) {
      throw new Error('Invalid publication continuation');
    }
  } else if (state.generation !== 1) {
    throw new Error('Invalid publication bootstrap');
  }
  const images = imageEntries(state.images);
  const files = render(state);
  checkImageBudget(files, images);
  const previousImages = imageEntries(previous?.images).map(([, image]) => image);
  const fresh = new Map();
  for (const [, image] of images) {
    const { key, blob, size, sha256 } = image;
    if (pngs.has(blob)) {
      const bytes = pngs.get(blob);
      if (!validSchedulePng(bytes) || blobId(bytes) !== blob
        || (hasImageChecksum(image) && (size !== bytes.length || sha256 !== hash(bytes)))) throw new Error('Invalid schedule PNG blob');
      fresh.set(blob, bytes);
    } else if (damaged?.has(blob) || !previousImages.some(old => old.key === key && old.blob === blob && old.size === size && old.sha256 === sha256)) {
      throw new Error('Missing schedule PNG blob');
    }
  }
  const stamp = state.publishedAt;
  const scratch = mkdtempSync(join(tmpdir(), 'prepared-index-'));
  const env = { GIT_INDEX_FILE: join(scratch, 'index'), ...commitIdentity(stamp) };
  try {
    for (const input of fresh.values()) git(repo, ['hash-object', '-w', '--stdin'], { input });
    if (damagedBlobs(repo, new Set(fresh.keys())).size) throw new Error('Could not store schedule PNG blob');
    if (uploadImage && state.imageSet) {
      for (const image of new Map(images.map(([, image]) => [image.sha256, image])).values()) {
        const bytes = fresh.get(image.blob) ?? git(repo, ['cat-file', 'blob', image.blob], { binary: true });
        if (!fresh.has(image.blob)) verifyImageBytes(bytes, image);
        uploadImage(imageObjectKey(state.imageSet, image.sha256), bytes, image, scratch);
      }
      // A publisher that outlives the protected window cannot expose swept keys.
      if (Date.now() - Date.parse(stamp) >= 10 * 60_000) throw new Error('Schedule R2 publication window elapsed');
    }
    function commitTree(contents) {
      const entries = Object.entries(contents).map(([path, input]) => {
        const blob = git(repo, ['hash-object', '-w', '--stdin'], { input });
        return `100644 ${blob}\t${path}\n`;
      });
      for (const [path, { blob }] of images) entries.push(`100644 ${blob}\t${path}\n`);
      git(repo, ['update-index', '--index-info'], { input: entries.join(''), env });
      const tree = git(repo, ['write-tree'], { env });
      return git(repo, ['commit-tree', tree, '-m', 'Publish prepared data v1'], { env });
    }
    const commit = commitTree(files);
    if (pushPublication(repo, base, clock?.ref ?? '', commit, state.addressClock === true ? commit : '')) return commit;
    const held = holdAddress(state, previous, base);
    validateCheckpoint(held);
    const fallback = commitTree(render(held));
    pushPublication(repo, base, '', fallback, '');
    return fallback;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
