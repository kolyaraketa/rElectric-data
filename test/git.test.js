import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fetchHistory, history, rows, readPublication, publish, DATA_REF, GUARD_REF } from '../src/git.js';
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
