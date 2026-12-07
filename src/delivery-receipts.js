import { validSchedule } from './checkpoint.js';
import { MAX_AGGREGATE_BASELINES } from './schedule-images.js';
import { boundaryResolver } from './time.js';

// Mirror the delivery fences' baseline rules. Cross the midnight boundary by
// civil date and inspect all viable same-date jobs until the capacity check.
export const RECEIPTS_SQL = `WITH days(slot, ts) AS (VALUES (0, ?), (1, ?)),
  date_ranges(slot, ts, min_day, max_day) AS (
    SELECT slot, ts, CAST(ts AS INTEGER) - 90000, CAST(ts AS INTEGER) FROM days
    UNION ALL SELECT slot, ts, 0, 0 FROM days
  ), dated AS (
    SELECT d.slot, d.ts, p.id, p.source_day, p.status, p.channel_message_id, p.state_json
    FROM date_ranges d CROSS JOIN schedule_publications p INDEXED BY schedule_publications_chart_source_day
    WHERE p.source_day BETWEEN d.min_day AND d.max_day
      AND (p.committed_at IS NOT NULL OR p.status = 'complete')
    UNION ALL
    SELECT d.slot, d.ts, p.id, p.source_day, p.status, p.channel_message_id, p.state_json
    FROM date_ranges d CROSS JOIN schedule_publications p
    WHERE p.source_day BETWEEN d.min_day AND d.max_day
      AND p.status IN ('prepared', 'published', 'obsolete') AND p.committed_at IS NULL
  ), sources AS (
    SELECT d.*, json_extract(s.source_json, '$.revision') AS revision,
      json_extract(s.source_json, '$.preparedCommit') AS prepared_commit,
      json_extract(s.source_json, '$.scheduleHash') AS schedule_hash,
      json_type(s.source_json, '$.forecast.tomorrowAnyWindows') AS tomorrow_type
    FROM dated d LEFT JOIN schedule_publication_sources s ON s.publication_id = d.id
  ), main_receipts AS (
    SELECT p.*, row_number() OVER (PARTITION BY p.slot ORDER BY COALESCE(a.message_id, p.channel_message_id) DESC, p.id DESC) AS rank
    FROM sources p LEFT JOIN schedule_send_attempts a ON a.publication_id = p.id AND a.image_type = 'main'
      AND a.status = 'receipt' AND a.receipt_verified = 1
    WHERE (p.source_day = CAST(p.ts AS INTEGER) OR p.source_day != 0 AND p.tomorrow_type IN ('true', 'false')
      OR p.source_day = 0 AND CASE WHEN json_valid(p.state_json)
        THEN CAST(json_extract(p.state_json, '$.schedule_today_ts') AS TEXT) END = p.ts
      OR (p.tomorrow_type IS NULL OR p.source_day = 0 AND p.tomorrow_type IN ('true', 'false'))
        AND CASE WHEN json_valid(p.state_json)
          THEN CAST(json_extract(p.state_json, '$.schedule_tomorrow_ts') AS TEXT) END = p.ts)
      AND COALESCE(a.message_id, p.channel_message_id) > 0
  ), comments AS (
    SELECT p.*, j.status AS job_status, a.status AS attempt_status, a.threaded,
      CASE WHEN a.status = 'receipt' AND a.threaded = 1 THEN a.message_id
        WHEN a.status IS NULL AND j.status = 'sent' THEN j.sent_message_id END AS message_id
    FROM sources p CROSS JOIN schedule_comment_jobs j ON j.publication_id = p.id
      AND COALESCE(j.schedule_ts, CASE WHEN json_valid(p.state_json)
        THEN CAST(json_extract(p.state_json, '$.schedule_' || j.image_type || '_ts') AS TEXT) END) = p.ts
    LEFT JOIN schedule_send_attempts a ON a.publication_id = j.publication_id AND a.image_type = j.image_type
  ), comment_receipts AS (
    SELECT *, row_number() OVER (PARTITION BY slot ORDER BY message_id DESC, id DESC) AS rank
    FROM comments WHERE message_id > 0
  ), viable AS (
    SELECT c.slot, c.revision, c.schedule_hash, MAX(c.prepared_commit) AS prepared_commit,
      row_number() OVER (PARTITION BY c.slot ORDER BY MAX(c.id) DESC) AS rank
    FROM comments c LEFT JOIN comment_receipts r ON r.slot = c.slot AND r.rank = 1
    LEFT JOIN schedule_send_attempts a ON a.publication_id = c.id AND a.image_type = 'main'
    WHERE c.message_id IS NULL AND c.id > COALESCE(r.id, 0)
      AND (c.job_status = 'pending' OR c.job_status = 'waiting_main'
        AND (c.status = 'prepared' OR a.status = 'receipt' OR a.status = 'sending' AND a.dispatch_at IS NOT 0))
    GROUP BY c.slot, c.revision, c.schedule_hash
  )
  SELECT 'main' AS chart, slot, revision, prepared_commit, schedule_hash FROM main_receipts WHERE rank = 1
  UNION ALL
  SELECT 'comment', slot, revision, prepared_commit, schedule_hash FROM comment_receipts WHERE rank = 1
  UNION ALL
  SELECT 'comment', slot, revision, prepared_commit, schedule_hash FROM viable WHERE rank <= ${MAX_AGGREGATE_BASELINES + 1}`;

const revision = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export async function readDeliveryReceipts(dates, env, request = fetch) {
  const { R2_ACCOUNT_ID: account, SCHEDULE_D1_DATABASE_ID: database, SCHEDULE_D1_READ_TOKEN: token } = env;
  if (!/^[a-f0-9]{32}$/.test(account ?? '') || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(database ?? '') || !token) {
    throw new Error('Missing read-only schedule D1 configuration');
  }
  const boundary = boundaryResolver();
  const params = dates.map(date => {
    const midnight = boundary(date, 0);
    if (midnight === null) throw new Error('Cannot resolve Kyiv schedule date');
    return String(midnight / 1000);
  });
  try {
    const response = await request(`https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${database}/query`, {
      method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ sql: RECEIPTS_SQL, params }), signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error();
    const { success, result } = await response.json();
    if (success !== true || !Array.isArray(result) || result.length !== 1 || result[0]?.success !== true
      || result[0].meta?.served_by_primary === false || result[0].meta?.changed_db === true
      || !Array.isArray(result[0].results) || result[0].results.length > 4 + 2 * (MAX_AGGREGATE_BASELINES + 1)) throw new Error();
    return result[0].results;
  } catch {
    throw new Error('Could not read schedule delivery baselines from D1');
  }
}

export async function resolveDeliveryPlan(schedule, guarded, receipts, known, readSnapshot) {
  const basis = { main: [null, null], today: [], tomorrow: [] };
  const required = new Map();
  for (const item of receipts) {
    const { slot, chart, revision: oid, prepared_commit: commit, schedule_hash: hash } = item;
    if (slot !== 0 && slot !== 1 || chart !== 'main' && chart !== 'comment') throw new Error('Invalid schedule receipt');
    if (schedule.any[slot] === null && (slot !== 0 || chart !== 'main')) continue;
    if (!revision(oid) || !revision(commit) || !digest(hash) || required.has(oid) && required.get(oid).schedule_hash !== hash) {
      throw new Error('Active schedule receipt lacks a verified source identity');
    }
    if (chart === 'main') {
      if (basis.main[slot] !== null) throw new Error('Duplicate dated main receipt');
      basis.main[slot] = oid;
    } else basis[slot === 0 ? 'today' : 'tomorrow'].push(oid);
    required.set(oid, item);
  }

  // This is the only new source that can reach Telegram while this generation
  // is being prepared. Others must already have appeared in the D1 snapshot.
  for (const [slot, type] of ['today', 'tomorrow'].entries()) {
    const index = guarded?.dates.indexOf(schedule.dates[slot]);
    if (schedule.any[slot] !== null && index >= 0 && guarded.any[index] !== null) basis[type].push(guarded.source.revision);
    basis[type] = [...new Set(basis[type])].sort();
    if (basis[type].length > MAX_AGGREGATE_BASELINES) {
      throw new Error(`Too many viable aggregate baselines for ${schedule.dates[slot]}; drain or reconcile pending delivery`);
    }
  }
  if (!basis.main[0] && basis.main[1]) throw new Error('Missing earlier dated main receipt');

  const loaded = new Map();
  for (const oid of [...new Set([...basis.main, ...basis.today, ...basis.tomorrow].filter(Boolean))].sort()) {
    const receipt = required.get(oid);
    const hash = receipt?.schedule_hash ?? guarded.hash;
    const fromCache = [schedule, guarded, ...known].find(prior => prior?.source.revision === oid && prior.hash === hash);
    const prior = fromCache ?? await readSnapshot(receipt);
    if (!validSchedule(prior) || prior.source.revision !== oid || prior.hash !== hash) {
      throw new Error(`Missing or mismatched historical schedule baseline ${oid}`);
    }
    loaded.set(oid, prior);
  }
  for (const [slot, type] of ['today', 'tomorrow'].entries()) {
    for (const oid of [basis.main[slot], ...basis[type]].filter(Boolean)) {
      const prior = loaded.get(oid), index = prior.dates.indexOf(schedule.dates[slot]);
      if (index < 0 || prior.any[index] === null && (basis[type].includes(oid) || index !== 0)) {
        throw new Error(`Historical schedule baseline ${oid} lacks displayed date ${schedule.dates[slot]}`);
      }
    }
  }
  return { basis, history: [...loaded.values()].filter(prior => prior.source.revision !== schedule.source.revision) };
}
