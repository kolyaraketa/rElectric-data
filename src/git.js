import { randomUUID } from 'node:crypto';
import { blobId, imageEntries, validSchedulePng } from './schedule-images.js';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { emptyState, oid, render } from './state.js';
import { digestAt, validateCheckpoint } from './checkpoint.js';

export const UPSTREAM = 'https://github.com/uapowerguardkit/outage-data-ua.git';
export const SOURCE_PATH = 'data/kyiv-region.json';
export const DATA_REF = 'refs/heads/prepared-data-v1';
export const GUARD_REF = 'refs/heads/prepared-data-v1-guard';
export const MAX_HISTORY = 4096;
const MAX_BLOB = 1024 * 1024;

function git(repo, args, { input, env, binary = false } = {}) {
  const result = spawnSync('git', ['-C', repo, ...args], {
    input, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env },
    encoding: binary ? null : 'utf8', timeout: 65_000, maxBuffer: 20 * MAX_BLOB,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = args[0] === 'push' ? result.stdout : '';
    throw new Error(`git ${args[0]} failed: ${String(result.stderr).trim()} ${detail}`.trim());
  }
  return binary ? result.stdout : result.stdout.trimEnd();
}

// null signals that the cursor cannot be proven to belong to this first-parent view.
export function history(repo, head, cursor, limit = MAX_HISTORY) {
  if (!oid(head) || (cursor != null && !oid(cursor))) throw new Error('Expected immutable Git revisions');
  if (cursor == null) {
    const [mode, , blob] = git(repo, ['ls-tree', head, '--', SOURCE_PATH]).split(/\s+/);
    return [utcRow({ revision: head, at: git(repo, ['show', '-s', '--format=%cI', head]),
      blob: mode === '100644' || mode === '100755' ? blob : null })];
  }
  if (head === cursor) return [];
  if (!git(repo, ['rev-list', '--first-parent', `--max-count=${limit}`, head]).split('\n').includes(cursor)) return null;
  const log = git(repo, ['log', '--first-parent', '--diff-merges=first-parent', '--reverse', '--no-renames',
    '--format=%H %cI', '--raw', '--no-abbrev', `${cursor}..${head}`, '--', SOURCE_PATH]);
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

export function fetchHistory(repo, cursor, upstream = UPSTREAM) {
  git(repo, ['init', '-q']);
  git(repo, ['remote', 'add', 'origin', upstream]);
  git(repo, ['config', 'remote.origin.promisor', 'true']);
  git(repo, ['config', 'remote.origin.partialclonefilter', 'blob:none']);
  let head;
  for (const depth of [32, 512, MAX_HISTORY]) {
    git(repo, ['fetch', '--quiet', '--no-tags', '--filter=blob:none', `--depth=${depth}`,
      'origin', head ?? 'refs/heads/main']);
    head ??= git(repo, ['rev-parse', 'FETCH_HEAD']);
    const metadata = history(repo, head, cursor);
    if (metadata) {
      warmBlobs(repo, metadata);
      return { head, metadata };
    }
  }
  throw new Error('Checkpoint is outside the bounded upstream first-parent history or upstream was rewritten');
}

function publicationBase(repo) {
  const listing = git(repo, ['ls-remote', '--refs', 'origin', DATA_REF, GUARD_REF]);
  if (!listing) return '';
  const refs = new Map(listing.split('\n').map(line => line.split('\t').reverse()));
  const base = refs.get(DATA_REF);
  if (!oid(base) || refs.size !== 2 || refs.get(GUARD_REF) !== base) {
    throw new Error('Publication refs disagree; recover from the guarded checkpoint');
  }
  return base;
}

function readCheckpoint(repo, base) {
  const bytes = git(repo, ['show', `${base}:checkpoint.json`]);
  let state;
  try {
    state = JSON.parse(bytes);
  } catch {
    throw new Error('Invalid publication checkpoint');
  }
  validateCheckpoint(state);
  return state;
}

function damagedBlobs(repo, ids) {
  if (!ids.size) return new Set();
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
  const expected = new Map(Object.entries(render(state)).map(([path, bytes]) => [path, blobId(bytes)]));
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
      if (!regular || expected.get(path) !== blob) throw new Error('Publication tree disagrees with its checkpoint');
      expected.delete(path);
    }
  }
  if (expected.size) throw new Error('Publication tree disagrees with its checkpoint');
  return new Set([...damaged, ...images.values(), ...damagedBlobs(repo, confirmed)]);
}

export function readPublication(repo) {
  const base = publicationBase(repo);
  if (!base) return { base, state: emptyState(randomUUID()), damagedImages: new Set() };
  try {
    git(repo, ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', 'origin', base]);
  } catch (cause) {
    throw new Error(`Cannot fetch guarded publication ${base} from origin. Verify origin and retry from a clean checkout. `
      + 'If remote objects are missing, ask the repository administrator to restore the exact objects from a verified copy '
      + 'or contact GitHub Support. Keep both publication refs in place.', { cause });
  }
  const state = readCheckpoint(repo, base);
  return { base, state, damagedImages: verifyPublicationTree(repo, base, state) };
}

export function publish(repo, base, state, pngs = new Map()) {
  validateCheckpoint(state);
  if (state.schedule && !state.images) throw new Error('Missing schedule PNGs');
  let previous;
  let damaged;
  if (base !== '') {
    if (!oid(base)) throw new Error('Invalid publication base');
    previous = readCheckpoint(repo, base);
    const anchor = digestAt({ ...state, firstId: state.events[0]?.id ?? null }, previous.lastId);
    if (state.streamId !== previous.streamId || state.generation !== previous.generation + 1
      || state.lastId < previous.lastId || state.logicalAt < previous.logicalAt
      || state.publishedAt < previous.publishedAt || anchor != null && anchor !== previous.lastDigest) {
      throw new Error('Invalid publication continuation');
    }
    damaged = verifyPublicationTree(repo, base, previous);
  } else if (state.generation !== 1) {
    throw new Error('Invalid publication bootstrap');
  }
  const images = imageEntries(state.images);
  const previousImages = imageEntries(previous?.images).map(([, image]) => image);
  const fresh = new Map();
  for (const [, { key, blob }] of images) {
    if (pngs.has(blob)) {
      const bytes = pngs.get(blob);
      if (!validSchedulePng(bytes) || blobId(bytes) !== blob) throw new Error('Invalid schedule PNG blob');
      fresh.set(blob, bytes);
    } else if (damaged?.has(blob) || !previousImages.some(image => image.key === key && image.blob === blob)) {
      throw new Error('Missing schedule PNG blob');
    }
  }
  const stamp = state.publishedAt;
  const scratch = mkdtempSync(join(tmpdir(), 'prepared-index-'));
  const env = { GIT_INDEX_FILE: join(scratch, 'index'), GIT_AUTHOR_DATE: stamp, GIT_COMMITTER_DATE: stamp,
    GIT_AUTHOR_NAME: 'rElectric Data', GIT_AUTHOR_EMAIL: 'actions@users.noreply.github.com',
    GIT_COMMITTER_NAME: 'rElectric Data', GIT_COMMITTER_EMAIL: 'actions@users.noreply.github.com' };
  try {
    for (const input of fresh.values()) git(repo, ['hash-object', '-w', '--stdin'], { input });
    if (damagedBlobs(repo, new Set(fresh.keys())).size) throw new Error('Could not store schedule PNG blob');
    const entries = Object.entries(render(state)).map(([path, input]) => {
      const blob = git(repo, ['hash-object', '-w', '--stdin'], { input });
      return `100644 ${blob}\t${path}\n`;
    });
    for (const [path, { blob }] of images) entries.push(`100644 ${blob}\t${path}\n`);
    git(repo, ['update-index', '--index-info'], { input: entries.join(''), env });
    const tree = git(repo, ['write-tree'], { env });
    const commit = git(repo, ['commit-tree', tree, '-m', 'Publish prepared data v1'], { env });
    try {
      git(repo, ['push', '--atomic', '--porcelain', `--force-with-lease=${DATA_REF}:${base}`,
        `--force-with-lease=${GUARD_REF}:${base}`, 'origin', `${commit}:${DATA_REF}`, `${commit}:${GUARD_REF}`]);
    } catch (error) {
      let accepted = false;
      try {
        accepted = publicationBase(repo) === commit;
      } catch {
        // The retry must reread the remote before building another transaction.
      }
      if (!accepted) throw error;
    }
    return commit;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
