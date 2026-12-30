import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fetchHistory, history, recoverHistory, rows, readPublication, publish, publishAddressClock, DATA_REF, GUARD_REF } from '../src/git.js';
import { withScheduleImages } from '../src/schedule-images.js';
import { hash } from '../src/schedule.js';
import { withAddress } from '../src/address.js';
import { advance, render } from '../src/state.js';

function repository(t) {
  const dir = mkdtempSync(join(tmpdir(), 'prepared-data-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Tester');
  git('config', 'user.email', 'tester@example.invalid');
  return { dir, git };
}

test('guards the address timestamp across restarts and concurrent clock and public updates', t => {
  const { dir, git } = repository(t);
  const remote = join(dir, 'remote.git');
  git('init', '-q', '--bare', remote);
  git('remote', 'add', 'origin', remote);
  const start = Date.parse('2025-01-01T10:00:00Z');
  const minute = n => start + n * 60_000;
  const input = (kind, m) => [kind, minute(m), minute(m)].join(',');
  const empty = readPublication(dir).state;
  const row = { revision: 'a'.repeat(40), blob: null, at: new Date(start).toISOString(), json: null };
  const first = withAddress(empty, advance(empty, [row], start), input('local', 0), start);
  const base = publish(dir, '', first.state);
  const prior = readPublication(dir);
  assert.equal(prior.clock.ref, base);
  const plan = (p, m, sample) => withAddress(p.state, advance(p.state, [], minute(m)), sample, minute(m), p.clock.updated);
  const observation = plan(prior, 5, input('local', 5));
  assert.equal(observation.changed, false);
  const marker = publishAddressClock(dir, prior, observation.clockUpdate);
  assert.equal(git('rev-list', '--count', marker), '2');
  const reader = repository(t);
  reader.git('remote', 'add', 'origin', remote);
  const reopened = readPublication(reader.dir);
  assert.equal(reopened.base, base);
  assert.deepEqual(reopened.state, first.state);
  assert.deepEqual(reopened.clock, { ref: marker, updated: minute(5) });
  assert.equal(plan(reopened, 6, input('normal', 4)).state.emergency.address.kind, 'local');
  assert.equal(plan(reopened, 6, input('local', 5)).clockUpdate, undefined);
  assert.throws(() => publishAddressClock(dir, prior, minute(6)), /git push failed/);
  const stale = plan(prior, 6, input('normal', 4));
  const heldHead = publish(dir, base, stale.state, undefined, undefined, prior.clock);
  const held = readPublication(reader.dir);
  assert.equal(held.base, heldHead);
  assert.deepEqual(held.clock, reopened.clock);
  assert.deepEqual(held.state.emergency.address, { ...first.state.emergency.address, supported: false });
  assert.equal(publish(dir, base, stale.state, undefined, undefined, reopened.clock), heldHead);
  const competing = plan(reopened, 7, input('normal', 7));
  assert.throws(() => publish(dir, base, competing.state, undefined, undefined, reopened.clock), /git push failed/);
  assert.equal(readPublication(dir).base, heldHead);
  const next = plan(held, 10, input('normal', 10));
  const head = publish(reader.dir, heldHead, next.state, undefined, undefined, held.clock);
  assert.throws(() => publishAddressClock(dir, reopened, minute(11)), /git push failed/);
  const cleared = readPublication(dir);
  assert.equal(cleared.base, head);
  assert.equal(cleared.clock.ref, head);
  assert.equal(cleared.state.emergency.address.kind, 'repaired');
  const refs = ['refs/heads/address-clock-v1', 'refs/heads/address-clock-v1-guard'];
  git('--git-dir', remote, 'update-ref', refs[0], marker);
  assert.equal(readPublication(dir).clock.updated, null);
  git('--git-dir', remote, 'update-ref', refs[1], marker);
  assert.equal(readPublication(dir).clock.updated, null);
  for (const name of refs) git('--git-dir', remote, 'update-ref', '-d', name);
  assert.equal(readPublication(dir).clock.updated, null);
});

test('walks pinned first-parent data changes, skips unrelated commits and rejects rewind', t => {
  const { dir, git } = repository(t);
  mkdirSync(join(dir, 'data'));
  const file = join(dir, 'data/kyiv-region.json');
  const commit = (name, value) => {
    writeFileSync(file, JSON.stringify({ value }));
    git('add', 'data');
    git('commit', '-qm', name);
    return git('rev-parse', 'HEAD');
  };
  const a = commit('initial', 1);
  git('commit', '--allow-empty', '-qm', 'unrelated');
  git('switch', '-qc', 'side');
  const b = commit('second', 2);
  git('switch', '-q', 'main');
  git('merge', '--no-ff', '-qm', 'merge', 'side');
  const merge = git('rev-parse', 'HEAD');
  const c = commit('third', 3);
  assert.deepEqual(history(dir, c, a).map(row => row.revision), [merge, c]);
  assert.deepEqual([...rows(dir, history(dir, c, a))].map(row => row.json.value), [2, 3]);
  assert.equal(history(dir, c, b), null);
  assert.equal(history(dir, a, c), null);
  assert.deepEqual(history(dir, c, c), []);
  assert.deepEqual(history(dir, c, null).map(row => row.revision), [c]);
  git('rm', '-q', 'data/kyiv-region.json');
  git('commit', '-qm', 'upstream omitted data');
  const deleted = git('rev-parse', 'HEAD');
  mkdirSync(join(dir, 'data'));
  writeFileSync(file, '{ invalid');
  git('add', 'data');
  git('commit', '-qm', 'upstream produced invalid JSON');
  const invalid = git('rev-parse', 'HEAD');
  writeFileSync(file, JSON.stringify('x'.repeat(1024 * 1024)));
  git('add', 'data');
  git('commit', '-qm', 'upstream produced oversized data');
  const oversized = git('rev-parse', 'HEAD');
  const recovered = commit('upstream restored data', 4);
  assert.deepEqual([...rows(dir, history(dir, recovered, c))].map(row => [row.revision, row.json]),
    [[deleted, null], [invalid, null], [oversized, null], [recovered, { value: 4 }]]);
});

test('deepens the pinned upstream view and hydrates only the required source blob', t => {
  const source = repository(t);
  const target = mkdtempSync(join(tmpdir(), 'prepared-fetch-test-'));
  t.after(() => rmSync(target, { recursive: true, force: true }));
  source.git('config', 'uploadpack.allowFilter', 'true');
  source.git('config', 'uploadpack.allowAnySHA1InWant', 'true');
  source.git('commit', '--allow-empty', '-qm', 'checkpoint');
  const cursor = source.git('rev-parse', 'HEAD');
  for (let i = 0; i < 32; i++) source.git('commit', '--allow-empty', '-qm', 'unrelated change');
  mkdirSync(join(source.dir, 'data'));
  writeFileSync(join(source.dir, 'data/kyiv-region.json'), '{"value":42}');
  source.git('add', 'data');
  source.git('commit', '-qm', 'current data');
  const view = fetchHistory(target, cursor, pathToFileURL(source.dir).href);
  assert.equal(view.head, source.git('rev-parse', 'HEAD'));
  assert.deepEqual([...rows(target, view.metadata)].map(row => row.json), [{ value: 42 }]);
});

function rewrittenHistory(t) {
  const { dir, git } = repository(t);
  git('commit', '--allow-empty', '-qm', 'initial');
  const initial = git('rev-parse', 'HEAD');
  mkdirSync(join(dir, 'data'));
  const observation = value => {
    writeFileSync(join(dir, 'data/kyiv-region.json'), JSON.stringify({ value }));
    git('add', 'data');
    git('commit', '-qm', `regional observation ${value}`);
    return git('rev-parse', 'HEAD');
  };
  const cursor = observation(1);
  const oldChange = observation(2);
  const before = observation(3);
  const tree = git('rev-parse', `${before}^{tree}`);
  const blob = git('rev-parse', `${before}:data/kyiv-region.json`);
  writeFileSync(join(dir, 'README'), 'changed outside the regional source');
  git('add', 'README');
  git('commit', '-qm', 'change other files');
  const otherTree = git('rev-parse', 'HEAD^{tree}');
  const squash = (previous = before, snapshot = tree) => git('commit-tree', snapshot, '-p', initial,
    '-m', 'chore: squash main to its initial commit', '-m', `Previous main: ${previous}`);
  const continueFrom = after => {
    git('switch', '--detach', after);
    rmSync(join(dir, 'data/kyiv-region.json'), { recursive: true });
    return observation(4);
  };
  return { dir, git, initial, cursor, oldChange, before, blob, otherTree, squash, continueFrom };
}

test('recovers the pinned compact-history bridge by matching both regional blobs', t => {
  const { dir, git, initial, cursor, oldChange, before, blob, otherTree, continueFrom } = rewrittenHistory(t);
  const after = git('commit-tree', otherTree, '-p', initial, '-m', 'compact snapshot');
  const head = continueFrom(after);
  const compact = { before, after, blob };
  assert.equal(history(dir, head, cursor), null);
  const metadata = recoverHistory(dir, head, cursor, { initial, compact });
  assert.deepEqual([...rows(dir, metadata)].map(row => [row.revision, row.json.value]),
    [[oldChange, 2], [before, 3], [head, 4]]);
  assert.throws(() => recoverHistory(dir, head, cursor, { initial, compact: { ...compact, before: oldChange } }),
    /boundary/i);
  assert.throws(() => recoverHistory(dir, head, cursor, { initial, compact: { ...compact, blob: 'a'.repeat(40) } }),
    /boundary/i);
});

test('recovers through successive squashes with identical trees and ordered first-parent ranges', t => {
  const { dir, initial, cursor, oldChange, before, squash, continueFrom } = rewrittenHistory(t);
  const after = squash();
  const firstHead = continueFrom(after);
  const secondSquash = squash(firstHead, `${firstHead}^{tree}`);
  const metadata = recoverHistory(dir, secondSquash, cursor, { initial });
  assert.deepEqual([...rows(dir, metadata)].map(row => [row.revision, row.json.value]),
    [[oldChange, 2], [before, 3], [firstHead, 4]]);
  assert.deepEqual(recoverHistory(dir, after, before, { initial }), []);
});

test('fetches past successive squashes when the checkpoint is at their shared initial commit', t => {
  const { dir, git, initial, cursor, oldChange, before, blob, otherTree, squash, continueFrom } = rewrittenHistory(t);
  const after = git('commit-tree', otherTree, '-p', initial, '-m', 'compact snapshot');
  const firstHead = continueFrom(after);
  const head = squash(firstHead, `${firstHead}^{tree}`);
  git('config', 'uploadpack.allowFilter', 'true');
  git('config', 'uploadpack.allowAnySHA1InWant', 'true');
  const fetch = tip => {
    git('update-ref', 'refs/heads/main', tip);
    const target = mkdtempSync(join(tmpdir(), 'prepared-root-test-'));
    t.after(() => rmSync(target, { recursive: true, force: true }));
    const view = fetchHistory(target, initial, pathToFileURL(dir).href, { initial, compact: { before, after, blob } });
    assert.equal(view.head, tip);
    return [...rows(target, view.metadata)].map(row => [row.revision, row.json.value]);
  };

  assert.deepEqual(fetch(head), [[cursor, 1], [oldChange, 2], [before, 3], [firstHead, 4]]);
  assert.throws(() => fetch(squash('a'.repeat(40))), /git fetch failed/i);
  assert.throws(() => fetch(squash(firstHead)), /squash tree/i);
  assert.throws(() => fetch(squash(cursor, `${cursor}^{tree}`)), /continuity/i);
  assert.deepEqual(fetch(before), [[cursor, 1], [oldChange, 2], [before, 3]]);
  assert.deepEqual(fetch(initial), []);
});

function extendHistory(dir, git, parent, count) {
  const commit = 'commit refs/recovery-budget\ncommitter Tester <tester@example.invalid> 1 +0000\ndata 7\npadding\n';
  const input = `${commit}from ${parent}\n\n${(commit + '\n').repeat(count - 1)}`;
  const result = spawnSync('git', ['-C', dir, 'fast-import', '--quiet', '--force'], { input, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return git('rev-parse', 'refs/recovery-budget');
}

test('allows exactly 4,096 recovery commits and rejects one more', t => {
  const { dir, git, initial, cursor, squash, continueFrom } = rewrittenHistory(t);
  const anchor = squash(cursor, `${cursor}^{tree}`);
  const change = continueFrom(anchor);
  const exact = extendHistory(dir, git, change, 4094);
  const over = extendHistory(dir, git, exact, 1);
  git('config', 'uploadpack.allowFilter', 'true');
  git('config', 'uploadpack.allowAnySHA1InWant', 'true');
  const fetch = head => {
    git('update-ref', 'refs/heads/main', head);
    const target = mkdtempSync(join(tmpdir(), 'prepared-budget-test-'));
    t.after(() => rmSync(target, { recursive: true, force: true }));
    const view = fetchHistory(target, cursor, pathToFileURL(dir).href, { initial });
    assert.equal(view.head, head);
    return [...rows(target, view.metadata)].map(row => [row.revision, row.json.value]);
  };
  assert.deepEqual(fetch(exact), [[change, 4]]);
  assert.throws(() => fetch(over), /recovery budget/i);
});

test('rejects a cumulative overrun across individually valid replay ranges and bridges', t => {
  const { dir, git, initial, cursor, squash, continueFrom } = rewrittenHistory(t);
  const middle = extendHistory(dir, git, continueFrom(squash()), 2048);
  const head = extendHistory(dir, git, squash(middle, `${middle}^{tree}`), 2048);
  assert.throws(() => recoverHistory(dir, head, cursor, { initial }), /recovery budget/i);
});

test('rejects squash metadata with the wrong tree, malformed SHA, or non-first-parent history', t => {
  const { dir, git, initial, cursor, otherTree, before, squash } = rewrittenHistory(t);
  assert.throws(() => recoverHistory(dir, squash(before, otherTree), cursor, { initial }), /tree/i);
  assert.throws(() => recoverHistory(dir, squash('main'), cursor, { initial }), /continuity/i);
  const withoutCursor = git('commit-tree', `${before}^{tree}`, '-p', initial, '-m', 'different first parent');
  const merge = git('commit-tree', `${before}^{tree}`, '-p', withoutCursor, '-p', before, '-m', 'merge');
  assert.throws(() => recoverHistory(dir, squash(merge), cursor, { initial }), /continuity/i);
});

test('fails closed when a previous main commit or a replay blob is missing', t => {
  const { dir, git, initial, cursor, oldChange, before, blob, squash } = rewrittenHistory(t);
  assert.throws(() => recoverHistory(dir, squash('a'.repeat(40)), cursor, { initial }), /git log failed/i);
  const head = squash();
  const replayBlob = git('rev-parse', `${oldChange}:data/kyiv-region.json`);
  rmSync(join(dir, '.git', 'objects', replayBlob.slice(0, 2), replayBlob.slice(2)));
  assert.throws(() => [...rows(dir, recoverHistory(dir, head, cursor, { initial }))], /Missing regional Git object/);
  rmSync(join(dir, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
  assert.throws(() => recoverHistory(dir, head, before, { initial }), /boundary blob/i);
});

test('treats an oversized squash boundary as unavailable and replays later observations', t => {
  const { dir, git, initial, cursor, before, squash, continueFrom } = rewrittenHistory(t);
  writeFileSync(join(dir, 'data/kyiv-region.json'), Buffer.alloc(21 * 1024 * 1024));
  git('add', 'data');
  git('commit', '-qm', 'oversized regional document');
  const oversized = git('rev-parse', 'HEAD');
  const head = continueFrom(squash(oversized, `${oversized}^{tree}`));
  assert.deepEqual([...rows(dir, recoverHistory(dir, head, cursor, { initial }))].slice(1)
    .map(row => [row.revision, row.json]), [[before, { value: 3 }], [oversized, null], [head, { value: 4 }]]);
});

test('replays the regional file and ignores descendants of a directory at its path', t => {
  const { dir, git, initial, before, squash, continueFrom } = rewrittenHistory(t);
  const path = join(dir, 'data/kyiv-region.json');
  rmSync(path);
  mkdirSync(path);
  writeFileSync(join(path, 'not-the-regional-document'), '{"value":99}');
  git('add', 'data');
  git('commit', '-qm', 'replace the document with a directory');
  const deletion = git('rev-parse', 'HEAD');
  writeFileSync(join(path, 'not-the-regional-document'), '{"value":100}');
  git('add', 'data');
  git('commit', '-qm', 'change the unrelated descendant');
  const previous = git('rev-parse', 'HEAD');
  const head = continueFrom(squash(previous, `${previous}^{tree}`));
  assert.deepEqual([...rows(dir, recoverHistory(dir, head, before, { initial }))].map(row => [row.revision, row.json]),
    [[deletion, null], [head, { value: 4 }]]);
});

test('publishes a guarded checkpoint, recovers a lost acknowledgement and fences stale leases', t => {
  const { dir, git } = repository(t);
  const remote = join(dir, 'remote.git');
  git('init', '-q', '--bare', remote);
  git('remote', 'add', 'origin', remote);
  const observe = (letter, minute) => ({ revision: letter.repeat(40), blob: 'b'.repeat(40),
    at: `2026-12-03T08:${minute}:43Z`, json: null });
  const initial = readPublication(dir);
  assert.equal(initial.base, '');
  const denied = spawnSync(process.execPath, [fileURLToPath(new URL('../src/prepare.js', import.meta.url)), 'publish'], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, GITHUB_ACTIONS: 'true',
      GITHUB_REPOSITORY: 'kolyaraketa/rElectric-data', DATA_PUBLICATION_ENABLED: 'true', ALLOW_DATA_BOOTSTRAP: 'false' },
  });
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /bootstrap requires explicit manual dispatch/i);
  const one = observe('a', '03');
  const first = advance(initial.state, [one], Date.parse(one.at)).state;
  assert.equal(readPublication(dir).base, '');

  const hook = join(remote, 'hooks/pre-receive');
  writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  assert.throws(() => publish(dir, '', first), /git push failed/);
  assert.equal(readPublication(dir).base, '');
  writeFileSync(hook, '#!/bin/sh\nexit 0\n');

  // Deliver the advertisement, then drop the server's push acknowledgement.
  const receive = join(dir, 'drop-ack.cjs');
  writeFileSync(receive, `#!${process.execPath}
const {spawn} = require('node:child_process');
const child = spawn('git', ['receive-pack', ...process.argv.slice(2)]);
process.stdin.pipe(child.stdin);
child.stderr.pipe(process.stderr);
let pending = Buffer.alloc(0), advertised = false;
child.stdout.on('data', chunk => {
  if (advertised) return;
  pending = Buffer.concat([pending, chunk]);
  while (pending.length >= 4) {
    const size = Number.parseInt(pending.toString('ascii', 0, 4), 16);
    if (size === 0) {
      process.stdout.write(pending.subarray(0, 4));
      advertised = true;
      break;
    }
    if (pending.length < size) break;
    process.stdout.write(pending.subarray(0, size));
    pending = pending.subarray(size);
  }
});
child.on('close', code => { process.exitCode = code; process.stdin.destroy(); });
`, { mode: 0o755 });
  git('config', 'remote.origin.receivepack', receive);
  const a = publish(dir, '', first);
  git('config', '--unset', 'remote.origin.receivepack');
  assert.equal(readPublication(dir).base, a);
  assert.deepEqual(readPublication(dir).state, first);
  const previewAgain = advance(readPublication(dir).state, [one], Date.parse(one.at));
  assert.equal(previewAgain.changed, false);

  const two = observe('c', '04');
  const next = advance(first, [two], Date.parse(two.at) + 3_600_000).state;
  const reopened = readPublication(dir);
  assert.equal(reopened.state.streamId, first.streamId);
  assert.throws(() => publish(dir, a, { ...next, streamId: '9'.repeat(36) }), /Invalid publication checkpoint/);
  const b = publish(dir, a, next);
  const three = observe('d', '05');
  const loser = advance(first, [three], Date.parse(three.at) + 3_600_000).state;
  assert.throws(() => publish(dir, a, loser), /stale info/);
  assert.deepEqual(readPublication(dir).state, next);
  assert.equal(git('ls-remote', 'origin', DATA_REF, GUARD_REF).split('\n').length, 2);
  assert.equal(git('rev-list', '--count', b), '1');
  for (const [path, expected] of Object.entries(render(next))) {
    assert.equal(git('show', `${b}:${path}`), expected.trim());
  }

  git('--git-dir', remote, 'update-ref', DATA_REF, a, b);
  assert.throws(() => readPublication(dir), /publication refs disagree/i);
  git('--git-dir', remote, 'update-ref', DATA_REF, b, a);
  const recovered = readPublication(dir);
  assert.equal(recovered.base, b);
  assert.deepEqual(recovered.state, next);

  git('--git-dir', remote, 'read-tree', b);
  const wrongBlob = git('rev-parse', `${b}:v1/emergency.json`);
  git('--git-dir', remote, 'update-index', '--cacheinfo', '100644', wrongBlob, 'v1/snapshot.json');
  const wrongTree = git('--git-dir', remote, 'write-tree');
  const wrongCommit = git('--git-dir', remote, '-c', 'user.name=Tester', '-c', 'user.email=tester@example.invalid',
    'commit-tree', wrongTree, '-m', 'corrupt generated tree');
  for (const ref of [DATA_REF, GUARD_REF]) git('--git-dir', remote, 'update-ref', ref, wrongCommit, b);
  assert.throws(() => readPublication(dir), /tree disagrees with its checkpoint/i);
  for (const ref of [DATA_REF, GUARD_REF]) git('--git-dir', remote, 'update-ref', ref, b, wrongCommit);
  assert.equal(readPublication(dir).base, b);
});

const clockRefs = ['refs/heads/address-clock-v1', 'refs/heads/address-clock-v1-guard'];
const start = Date.parse('2026-12-04T08:00:00Z');
const minute = m => start + m * 60_000;
const sample = (kind, m) => [kind, minute(m), minute(m)].join(',');

function addressRepo(t) {
  const { dir, git } = repository(t);
  const remote = join(dir, 'remote.git');
  git('init', '-q', '--bare', remote);
  git('remote', 'add', 'origin', remote);
  const empty = readPublication(dir).state;
  const row = { revision: 'a'.repeat(40), blob: null, at: new Date(start).toISOString(), json: null };
  const first = withAddress(empty, advance(empty, [row], start), sample('local', 0), start);
  const base = publish(dir, '', first.state);
  const marker = publishAddressClock(dir, readPublication(dir), minute(5));
  return { dir, git, remote, base, marker };
}

for (const failure of ['missing', 'split', 'unreadable', 'denied', 'invalid candidate']) {
  test('publishes schedule and district changes while holding address evidence: ' + failure, async t => {
    const { dir, git, remote, base, marker } = addressRepo(t);
    const setRef = (ref, sha) => git('--git-dir', remote, 'update-ref', ref, sha);
    if (failure === 'missing') for (const ref of clockRefs) git('--git-dir', remote, 'update-ref', '-d', ref);
    if (failure === 'split') setRef(clockRefs[0], base);
    if (failure === 'unreadable') for (const ref of clockRefs) git('--git-dir', remote, 'config', '--add', 'uploadpack.hideRefs', ref);
    const hook = join(remote, 'hooks/pre-receive');
    if (failure === 'denied') writeFileSync(hook, '#!/bin/sh\nif grep -q address-clock; then exit 1; fi\n', { mode: 0o755 });
    const { state, clock } = readPublication(dir);
    const at = new Date(minute(8)).toISOString();
    const today = Date.parse('2026-12-03T22:00:00Z') / 1000;
    const text = 'У Бучанському районі діють екстрені відключення.';
    const row = { revision: 'b'.repeat(40), blob: 'c'.repeat(40), at, json: {
      regionId: 'kyiv-region', lastUpdated: at, lastUpdateStatus: { status: 'parsed', ok: true, code: 200, at },
      meta: { schemaVersion: '1.0.0', attentionHash: hash(text) }, attention: { text },
      fact: { today, update: '04.12.2026 10:08', data: { [today]: { 'GPV6.2': { 12: 'no' } } } },
    } };
    const regional = await withScheduleImages(advance(state, [row], minute(8)), minute(8));
    const result = withAddress(state, regional, sample('normal', 8), minute(8), clock.updated);
    if (failure === 'invalid candidate') result.state.emergency.address.kind = 'unknown';
    const head = publish(dir, base, result.state, result.pngs, undefined, clock);
    const held = readPublication(dir);
    assert.equal(held.base, head);
    assert.equal(held.state.addressClock, base);
    assert.equal(held.state.emergency.address.kind, 'local');
    assert.equal(held.state.emergency.address.supported, false);
    assert.equal(held.state.emergency.address.generation, 1);
    assert.equal(held.state.emergency.bucha.restricted, true);
    assert.equal(held.state.schedule.source.revision, row.revision);
    assert.deepEqual(held.state.events.map(e => e.type), ['schedule', 'emergency']);
    assert.equal(held.damagedImages.size, 0);
    if (failure === 'denied') writeFileSync(hook, '#!/bin/sh\nexit 0\n');
    if (failure === 'unreadable') git('--git-dir', remote, 'config', '--unset-all', 'uploadpack.hideRefs');
    for (const ref of clockRefs) {
      if (failure !== 'missing' && failure !== 'split') assert.equal(git('--git-dir', remote, 'rev-parse', ref), marker);
      setRef(ref, marker);
    }
    const resumed = readPublication(dir);
    assert.equal(resumed.clock.updated, minute(5));
    const plan = m => withAddress(resumed.state, advance(resumed.state, [], minute(10)), sample('normal', m),
      minute(10), resumed.clock.updated);
    for (const m of [4, 7]) assert.equal(plan(m).state.emergency.address.kind, 'local');
    const next = plan(10);
    publish(dir, head, next.state, next.pngs, undefined, resumed.clock);
    const recovered = readPublication(dir);
    assert.equal(recovered.state.emergency.address.kind, 'repaired');
    assert.equal(recovered.clock.ref, recovered.base);
    assert.equal(recovered.state.lastDigest, held.state.lastDigest);
  });
}

test('quarantines an invalid stored address without trusting a new clearance or relaxing public integrity', t => {
  const { dir, git, remote, base } = addressRepo(t);
  const state = readPublication(dir).state;
  state.emergency.address.updated = 'broken';
  git('--git-dir', remote, 'read-tree', base);
  const path = join(dir, 'checkpoint.json');
  writeFileSync(path, render(state)['checkpoint.json']);
  const blob = git('--git-dir', remote, 'hash-object', '-w', path);
  git('--git-dir', remote, 'update-index', '--cacheinfo', '100644', blob, 'checkpoint.json');
  const tree = git('--git-dir', remote, 'write-tree');
  const corrupt = git('--git-dir', remote, '-c', 'user.name=Tester', '-c', 'user.email=tester@example.invalid',
    'commit-tree', tree, '-m', 'bad address');
  for (const ref of [DATA_REF, GUARD_REF]) git('--git-dir', remote, 'update-ref', ref, corrupt, base);
  const held = readPublication(dir);
  assert.equal(held.clock.updated, null);
  for (const m of [60, 120]) {
    const pub = readPublication(dir);
    const next = withAddress(pub.state, advance(pub.state, [], minute(m)), sample('normal', m), minute(m), pub.clock.updated);
    publish(dir, pub.base, next.state, next.pngs, undefined, pub.clock);
    const latest = readPublication(dir);
    assert.equal(latest.state.generation, 1 + m / 60);
    assert.equal(latest.state.emergency.address, undefined);
    assert.equal(latest.state.addressClock, corrupt);
    assert.equal(latest.clock.updated, null);
  }
});

test('a denied timestamp-only write fences a later stale recovery even after restart', t => {
  const { dir, remote, base, marker } = addressRepo(t);
  const hook = join(remote, 'hooks/pre-receive');
  writeFileSync(hook, '#!/bin/sh\nif grep -q address-clock; then exit 1; fi\n', { mode: 0o755 });
  publishAddressClock(dir, readPublication(dir), minute(10));
  const { state, clock } = readPublication(dir);
  assert.equal(state.addressClock, base);
  assert.equal(clock.ref, marker);
  assert.equal(state.emergency.address.supported, false);
  assert.equal(withAddress(state, advance(state, [], minute(11)), sample('normal', 9), minute(11), clock.updated)
    .state.emergency.address.kind, 'local');
});

test('a missing clock guard after expiry persists the latest gap and fences a delayed clearance on restart', t => {
  const { dir, git, remote, base, marker } = addressRepo(t);
  git('--git-dir', remote, 'update-ref', '-d', clockRefs[1]);
  const poll = (m, kind, stamp = m) => {
    const { state, base, clock } = readPublication(dir);
    const plan = withAddress(state, advance(state, [], minute(m)), [kind, minute(stamp), minute(m)].join(','),
      minute(m), clock.updated);
    if (plan.changed) publish(dir, base, plan.state, plan.pngs, undefined, clock);
    return readPublication(dir);
  };
  for (const m of [20, 25]) {
    const held = poll(m, 'local');
    assert.equal(held.state.addressClock, base);
    assert.equal(held.state.emergency.address.supported, false);
    assert.equal(held.state.emergency.address.generation, 1);
  }
  git('--git-dir', remote, 'update-ref', clockRefs[1], marker);
  for (const stale of [20, 23, 25]) assert.equal(poll(30, 'normal', stale).state.emergency.address.kind, 'local');
  const cleared = poll(30, 'normal');
  assert.equal(cleared.state.emergency.address.kind, 'repaired');
  assert.equal(cleared.state.emergency.address.at, minute(30));
  assert.equal(cleared.clock.ref, cleared.base);
  const next = publishAddressClock(dir, cleared, minute(35));
  assert.equal(git('rev-list', '--count', next), '2');
  assert.equal(readPublication(dir).clock.updated, minute(35));
  assert.equal(poll(40, 'local', 32).state.emergency.address.kind, 'repaired');
});

test('denied clock creation does not generate repeated address-only publications or image uploads', async t => {
  const { dir, git } = repository(t);
  const remote = join(dir, 'remote.git');
  git('init', '-q', '--bare', remote);
  git('remote', 'add', 'origin', remote);
  const today = Date.parse('2026-12-03T22:00:00Z') / 1000;
  const at = new Date(start).toISOString();
  const row = { revision: 'a'.repeat(40), blob: 'b'.repeat(40), at, json: {
    regionId: 'kyiv-region', lastUpdated: at, lastUpdateStatus: { status: 'parsed', ok: true, code: 200, at },
    meta: { schemaVersion: '1.0.0' }, fact: { today, update: '04.12.2026 10:00',
      data: { [today]: { 'GPV6.2': { 12: 'no' } } } },
  } };
  const hook = join(remote, 'hooks/pre-receive');
  writeFileSync(hook, '#!/bin/sh\nif grep -q address-clock; then exit 1; fi\n', { mode: 0o755 });
  let uploads = 0, now = start;
  t.mock.method(Date, 'now', () => now);
  const poll = async m => {
    now = minute(m);
    const { base, state, clock } = readPublication(dir);
    const prepared = await withScheduleImages(advance(state, m === 0 ? [row] : [], now), now);
    const plan = withAddress(state, prepared, sample('normal', m), now, clock?.updated);
    if (plan.changed) publish(dir, base, plan.state, plan.pngs, () => uploads++, clock);
    return readPublication(dir);
  };
  const first = await poll(0);
  assert.equal(first.state.emergency.address, undefined);
  assert.equal(first.state.generation, 1);
  assert.equal(uploads, 3);
  for (const m of [5, 10, 15]) await poll(m);
  assert.equal(readPublication(dir).base, first.base);
  assert.equal(uploads, 3);
  writeFileSync(hook, '#!/bin/sh\nexit 0\n');
  const adopted = await poll(60);
  assert.equal(adopted.state.emergency.address.kind, 'normal');
  assert.equal(adopted.clock.ref, adopted.base);
  assert.equal(adopted.state.generation, 2);
  assert.equal(uploads, 6);
  now = minute(65);
  const refreshed = publishAddressClock(dir, adopted, now);
  assert.equal(git('rev-list', '--count', refreshed), '2');
  assert.equal(readPublication(dir).clock.updated, now);
});

test('the publisher confirms channel updates only after guarded success and replays without another generation', t => {
  const upstream = repository(t);
  mkdirSync(join(upstream.dir, 'data'));
  writeFileSync(join(upstream.dir, 'data/kyiv-region.json'), '{}');
  upstream.git('add', 'data');
  upstream.git('commit', '-qm', 'fixture');
  const { dir, git } = repository(t);
  git('init', '-q', '--bare', 'remote.git');
  git('remote', 'add', 'origin', join(dir, 'remote.git'));
  const hook = join(dir, 'remote.git/hooks/pre-receive');
  writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const mock = join(dir, 'offline.mjs');
  const date = Math.floor(Date.now() / 1000);
  writeFileSync(mock, `
    globalThis.fetch = async (url, init) => {
      if (!url.endsWith('/getUpdates')) throw Error('Unexpected request');
      const { offset } = JSON.parse(init.body);
      console.log(offset ? 'Confirmed ' + offset : 'Polled');
      return Response.json({ ok: true, result: offset ? [] : [{ update_id: 72, channel_post: {
        chat: { id: -1001234567890, type: 'channel', username: 'dtek_ua' },
        message_id: 5002, date: ${date}, text: 'Київщина: тривають екстрені відключення',
      } }] });
    };
  `);
  const run = () => spawnSync(process.execPath, ['--import', mock,
    fileURLToPath(new URL('../src/prepare.js', import.meta.url)), 'publish'], {
    cwd: dir, encoding: 'utf8', timeout: 30000,
    env: { PATH: process.env.PATH, GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'url.' + pathToFileURL(upstream.dir).href + '.insteadOf',
      GIT_CONFIG_VALUE_0: 'https://github.com/uapowerguardkit/outage-data-ua.git',
      GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'kolyaraketa/rElectric-data',
      DATA_PUBLICATION_ENABLED: 'true', ALLOW_DATA_BOOTSTRAP: 'true',
      REGIONAL_BOT_TOKEN: '123456:offline_reader_only', DTEK_CHANNEL_ID: '-1001234567890',
      R2_ACCOUNT_ID: '0'.repeat(32), R2_IMAGE_BUCKET: 'test', R2_IMAGE_ACCESS_KEY_ID: 'fixture', R2_IMAGE_SECRET_ACCESS_KEY: 'fixture' },
  });
  const failed = run();
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stdout, /Polled/);
  assert.doesNotMatch(failed.stdout, /Confirmed/);
  assert.match(failed.stderr, /git push failed/);
  assert.equal(readPublication(dir).base, '');
  writeFileSync(hook, '#!/bin/sh\nexit 0\n');
  const success = run();
  assert.equal(success.status, 0, success.stderr);
  assert.match(success.stdout, /Published [a-f0-9]{40}\nConfirmed 73/);
  const saved = readPublication(dir);
  assert.equal(saved.state.emergency.regional.dtek, 5002);
  const replay = run();
  assert.equal(replay.status, 0, replay.stderr);
  assert.match(replay.stdout, /Confirmed 73/);
  assert.equal(readPublication(dir).base, saved.base);
});
