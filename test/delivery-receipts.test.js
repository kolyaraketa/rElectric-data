import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { readDeliveryReceipts, resolveDeliveryPlan } from '../src/delivery-receipts.js';
import { archivedScheduleReader, history, rows } from '../src/git.js';
import { hash } from '../src/schedule.js';
import { advance, emptyState } from '../src/state.js';

const fixture = name => JSON.parse(readFileSync(new URL(`fixtures/gpv-6-2-${name}.json`, import.meta.url)));
const current = fixture('current').schedule;
const previous = fixture('previous');
const env = { R2_ACCOUNT_ID: 'a'.repeat(32), SCHEDULE_D1_DATABASE_ID: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  SCHEDULE_D1_READ_TOKEN: 'test-only' };
const midnight = Date.parse('2026-12-03T22:00:00Z') / 1000;

function receipt(chart, slot, schedule, commit = 'b'.repeat(40)) {
  return { chart, slot, revision: schedule.source.revision, prepared_commit: commit, schedule_hash: schedule.hash };
}

test('queries a bounded viable cohort, retaining older same-date jobs until a confirmed replacement exists', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE schedule_publications(id INTEGER PRIMARY KEY, source_day INTEGER, status TEXT, committed_at INTEGER, channel_message_id INTEGER, state_json TEXT);
    CREATE INDEX schedule_publications_chart_source_day ON schedule_publications(source_day, committed_at)
      WHERE committed_at IS NOT NULL OR status = 'complete';
    CREATE TABLE schedule_publication_sources(publication_id INTEGER PRIMARY KEY, source_json TEXT);
    CREATE TABLE schedule_send_attempts(publication_id INTEGER, image_type TEXT, status TEXT, message_id INTEGER, receipt_verified INTEGER,
      threaded INTEGER, dispatch_at INTEGER, PRIMARY KEY(publication_id, image_type));
    CREATE TABLE schedule_comment_jobs(publication_id INTEGER, image_type TEXT, status TEXT, schedule_ts TEXT, sent_message_id INTEGER,
      PRIMARY KEY(publication_id, image_type));`);
  const publish = (id, date, { channel = null, status = 'complete', windows = null, state = {} } = {}) => {
    const rev = id.toString(16).padStart(40, '0');
    db.prepare('INSERT INTO schedule_publications VALUES (?, ?, ?, ?, ?, ?)').run(id, date, status,
      status === 'complete' ? 100 : null, channel, JSON.stringify(state));
    db.prepare('INSERT INTO schedule_publication_sources VALUES (?, ?)').run(id,
      JSON.stringify({ revision: rev, preparedCommit: rev, scheduleHash: hash(rev), forecast: { tomorrowAnyWindows: windows } }));
    return rev;
  };
  const comment = (id, type, date, status, message = null) => {
    db.prepare('INSERT INTO schedule_comment_jobs VALUES (?, ?, ?, ?, ?)').run(id, type, status, date == null ? null : String(date), message);
  };
  const older = publish(1, midnight - 86400, { channel: 1, windows: true });
  comment(1, 'tomorrow', midnight, 'pending');
  const delivered = publish(2, midnight - 86400, { channel: 2, windows: false, state: { schedule_tomorrow_ts: midnight } });
  comment(2, 'tomorrow', null, 'sent', 9);
  const queued = publish(3, midnight, { channel: 3, windows: true });
  comment(3, 'today', midnight, 'pending');
  comment(3, 'tomorrow', midnight + 86400, 'pending');
  db.prepare("INSERT INTO schedule_send_attempts VALUES (3, 'today', 'sending', NULL, 0, 0, NULL)").run();
  const stillWaiting = publish(4, midnight, { status: 'prepared' });
  comment(4, 'today', midnight, 'waiting_main');
  publish(5, midnight, { status: 'obsolete' });
  comment(5, 'today', midnight, 'waiting_main');
  for (let id = 100; id < 700; id++) {
    publish(id, midnight - 10 * 86400);
    comment(id, 'today', midnight - 10 * 86400, 'pending');
  }
  const request = async (url, options) => {
    assert.equal(url, `https://api.cloudflare.com/client/v4/accounts/${env.R2_ACCOUNT_ID}/d1/database/${env.SCHEDULE_D1_DATABASE_ID}/query`);
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    const { sql, params } = JSON.parse(options.body);
    assert.deepEqual(params, [midnight, midnight + 86400].map(String));
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...params);
    assert(plan.some(row => row.detail.includes('schedule_publications_chart_source_day (source_day>? AND source_day<?)')));
    return Response.json({ success: true, result: [{ success: true,
      meta: { served_by_primary: true, changed_db: false }, results: db.prepare(sql).all(...params) }] });
  };
  const rows = await readDeliveryReceipts(current.dates, env, request);
  assert.deepEqual(rows.filter(row => row.chart === 'main').map(row => row.revision), [queued, queued]);
  assert.deepEqual(rows.filter(row => row.chart === 'comment' && row.slot === 0).map(row => row.revision).sort(),
    [delivered, queued, stillWaiting].sort());
  assert(!rows.some(row => row.revision === older));

  const legacyState = { schedule_tomorrow_ts: midnight };
  publish(20, midnight - 86400, { channel: 100, windows: null, state: legacyState });
  publish(21, midnight - 86400, { channel: 98, state: legacyState });
  db.prepare('DELETE FROM schedule_publication_sources WHERE publication_id = 21').run();
  const legacy = (await readDeliveryReceipts(current.dates, env, request)).find(row => row.chart === 'main' && row.slot === 0);
  assert.equal(legacy.revision, null);
  await assert.rejects(resolveDeliveryPlan(current, null, [legacy], [], assert.fail),
    /Active schedule receipt lacks a verified source identity/);
  db.prepare('DELETE FROM schedule_publications WHERE id IN (20, 21)').run();

  publish(22, 0, { channel: 98, state: { schedule_today_ts: midnight } });
  db.prepare('DELETE FROM schedule_publication_sources WHERE publication_id = 22').run();
  publish(23, 0, { channel: 300, windows: true });
  publish(24, 0, { state: { schedule_tomorrow_ts: midnight } });
  comment(24, 'tomorrow', null, 'sent', 400);
  db.prepare('DELETE FROM schedule_publication_sources WHERE publication_id = 24').run();
  const zeroTomorrow = publish(25, 0, { channel: 99, windows: true, state: { schedule_tomorrow_ts: midnight + 86400 } });
  const imported = await readDeliveryReceipts(current.dates, env, request);
  assert.equal(imported.find(row => row.chart === 'main' && row.slot === 0).revision, null);
  assert.equal(imported.find(row => row.chart === 'main' && row.slot === 1).revision, zeroTomorrow);
  assert.equal(imported.find(row => row.chart === 'comment' && row.slot === 0).revision, null);
  await assert.rejects(resolveDeliveryPlan(current, null, imported, [], assert.fail),
    /Active schedule receipt lacks a verified source identity/);
  db.prepare('DELETE FROM schedule_publications WHERE id IN (22, 23, 24, 25)').run();

  for (let id = 6; id < 15; id++) {
    publish(id, midnight, { status: 'prepared' });
    comment(id, 'today', midnight, 'waiting_main');
  }
  const overCapacity = await readDeliveryReceipts(current.dates, env, request);
  assert.equal(overCapacity.filter(row => row.chart === 'comment' && row.slot === 0).length, 6);
  await assert.rejects(resolveDeliveryPlan(current, null, overCapacity, [], assert.fail), /Too many viable aggregate baselines/);
  await assert.rejects(readDeliveryReceipts(current.dates, env, async () => Response.json({ success: false })),
    /Could not read schedule delivery baselines/);
});

test('backfills a pruned baseline from the pinned prepared snapshot and rejects corrupt or missing proof', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'prepared-delivery-archive-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  mkdirSync(join(dir, 'v1'));
  writeFileSync(join(dir, 'v1', 'snapshot.json'), JSON.stringify(previous));
  git('add', 'v1/snapshot.json');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Historical archive fixture');
  const pinned = git('rev-parse', 'HEAD');
  const plan = await resolveDeliveryPlan(current, null,
    [receipt('main', 0, previous.schedule, pinned), receipt('comment', 0, previous.schedule, pinned)], [],
    archivedScheduleReader(dir, dir, previous.streamId));
  assert.deepEqual(plan, {
    basis: { main: [previous.schedule.source.revision, null], today: [previous.schedule.source.revision], tomorrow: [] },
    history: [previous.schedule],
  });
  await assert.rejects(resolveDeliveryPlan(current, null, [receipt('main', 0, previous.schedule, pinned)], [],
    archivedScheduleReader(dir, dir, 'unexpected stream')), /Invalid historical prepared schedule stream/);
  await assert.rejects(resolveDeliveryPlan(current, null, [receipt('main', 0, previous.schedule)], [],
    archivedScheduleReader(dir, dir, previous.streamId)), /unavailable from prepared and upstream archives/);
  await assert.rejects(resolveDeliveryPlan(current, null,
    [{ ...receipt('main', 0, previous.schedule, pinned), schedule_hash: hash('wrong hash') }], [],
    archivedScheduleReader(dir, dir, previous.streamId)), /Missing or mismatched historical schedule baseline/);
  await assert.rejects(resolveDeliveryPlan(current, null,
    [{ ...receipt('main', 0, previous.schedule, pinned), revision: null }], [], assert.fail),
    /Active schedule receipt lacks a verified source identity/);
});

test('archive fallback matches first-parent acceptance across Kyiv midnight', async t => {
  for (const [name, at, shallow] of [
    ['ordinary rollover', '2026-12-03T22:00:08.000Z', false],
    ['committer clock moves backward', '2026-12-03T21:59:58.000Z', false],
    ['shallow history with an unrelated later clock', '2026-12-03T21:59:58.000Z', true],
  ]) {
    await t.test(name, async t => {
      const dir = mkdtempSync(join(tmpdir(), 'prepared-delivery-upstream-'));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      const recordCommit = (commitTime, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=Test',
        '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Historical observation', ...args], {
        env: { ...process.env, GIT_AUTHOR_DATE: commitTime, GIT_COMMITTER_DATE: commitTime },
      });
      const commit = (commitTime, observed, today, update, checked = observed) => {
        const fact = { today, update, data: { [today]: { 'GPV6.2': { 3: 'first' } } } };
        writeFileSync(join(dir, 'data', 'kyiv-region.json'), JSON.stringify({ regionId: 'kyiv-region',
          meta: { schemaVersion: '1.0.0' }, lastUpdated: observed,
          lastUpdateStatus: { at: checked, status: 'parsed', ok: true, code: 200 }, fact }));
        git('add', 'data/kyiv-region.json');
        recordCommit(commitTime);
        return git('rev-parse', 'HEAD');
      };

      git('init', '-q');
      recordCommit('2026-12-03T21:57:00.000Z', '--allow-empty');
      mkdirSync(join(dir, 'data'));
      const accepted = '2026-12-03T22:00:07.000Z';
      const observed = '2026-12-03T21:59:30.000Z';
      const parent = commit(accepted, '2026-12-03T21:58:00.000Z', midnight - 86400, '03.12.2026 23:58');
      if (shallow) {
        // The later clock is unrelated to the regional file. The earlier regional clock must carry through.
        recordCommit('2026-12-04T03:00:00.000Z', '--allow-empty');
      }
      const revision = commit(at, observed, midnight, '04.12.2026 00:00', '2026-12-03T22:00:03.000Z');
      const replayAt = Math.max(Date.parse(at), Date.parse(accepted));
      const baseline = advance(emptyState(previous.streamId), rows(dir, history(dir, parent, null)), replayAt).state;
      const normal = advance(baseline, rows(dir, history(dir, revision, parent)), replayAt).state;
      const source = normal.schedule;
      assert.equal(normal.logicalAt, replayAt);
      assert.equal(source.source.revision, revision);
      assert.equal(source.source.observedAt, observed);
      assert.equal(source.source.updateKyiv, '2026-12-04T00:00:00');
      const upstream = shallow ? join(dir, 'shallow') : dir;
      if (shallow) {
        git('config', 'uploadpack.allowFilter', 'true');
        git('clone', '-q', '--depth=1', pathToFileURL(dir).href, upstream);
        assert.equal(git('-C', upstream, 'rev-list', '--count', 'HEAD'), '1');
      }
      const readArchive = archivedScheduleReader(dir, upstream, previous.streamId);
      const plan = await resolveDeliveryPlan(current, null, [receipt('comment', 0, source)], [], readArchive);
      assert.deepEqual(plan.history, [source]);
      await assert.rejects(resolveDeliveryPlan(current, null,
        [{ ...receipt('comment', 0, source), schedule_hash: hash('unrelated midnight schedule') }], [], readArchive),
      /Missing or mismatched historical schedule baseline/);

      const invalid = commit('2026-12-03T22:00:09.000Z', '2026-12-03T22:00:10.000Z', midnight, '04.12.2026 00:00:09');
      const rejected = advance(normal, rows(dir, history(dir, invalid, revision)), Date.parse('2026-12-03T22:00:09Z'));
      assert.equal(rejected.state.schedule.source.revision, revision);
      assert.throws(() => readArchive({ ...receipt('comment', 0, source), revision: invalid }),
        /unavailable from prepared and upstream archives/);
    });
  }
});

test('checks every viable candidate from the previous guard before enabling variants', async () => {
  const plan = await resolveDeliveryPlan(current, previous.schedule, [], [], assert.fail);
  assert.deepEqual(plan.basis, { main: [null, null], today: [previous.schedule.source.revision], tomorrow: [] });
  assert.deepEqual(plan.history, [previous.schedule]);
  const candidate = ordinal => ({ ...receipt('comment', 0, previous.schedule), revision: ordinal.toString().padStart(40, '0') });
  await assert.rejects(resolveDeliveryPlan(current, previous.schedule, [1, 2, 3, 4].map(candidate), [], assert.fail),
    /Too many viable aggregate baselines/);
});
