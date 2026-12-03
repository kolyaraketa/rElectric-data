import { cursorDecision } from './checkpoint.js';

function decide(state, publication, now) {
  const revision = state?.consumerRevision;
  if (!Number.isSafeInteger(revision) || revision < 0 || revision === Number.MAX_SAFE_INTEGER
    || !Array.isArray(state.pending) || state.cursor !== null && typeof state.cursor !== 'object') {
    return { status: 'invalid', notifications: [], expired: [] };
  }
  return cursorDecision(state.cursor, publication, now, state.pending);
}

async function commit(store, state, publication, decision, intent) {
  const expected = state.consumerRevision;
  const consumerRevision = expected + 1;
  const next = { consumerRevision, cursor: decision.cursor, pending: decision.pending, snapshot: publication.snapshot };
  const status = await store.commit(expected, next, intent);
  if (status === 'committed') return { status, consumerRevision };
  if (status === 'stale' || status === 'duplicate') return { status };
  throw new Error('Unconfirmed consumer-state commit');
}

export async function scanConsumer(store, state, publication, now) {
  const decision = decide(state, publication, now);
  if (!decision.cursor) return decision;
  const result = await commit(store, state, publication, decision);
  return result.status === 'committed' ? { ...decision, consumerRevision: result.consumerRevision } : result;
}

export async function claimDelivery(store, state, publication, now, target) {
  const decision = decide(state, publication, now);
  if (!decision.cursor) return decision;
  const notice = decision.notifications.find(({ event, change }) =>
    event.id === target?.eventId && change[0] === target?.district);
  if (!notice) return { status: 'ineligible' };

  const { streamId } = decision.cursor;
  const { eventId, district } = target;
  const intent = { key: `${streamId}:${eventId}:${district}`, streamId, eventId, district,
    change: notice.change, claimedAt: new Date(now).toISOString() };
  delete decision.cursor.baselines[district];
  decision.pending = decision.pending.filter(({ change }) => change[0] !== district);
  const result = await commit(store, state, publication, decision, intent);
  return result.status === 'committed' ? { ...result, status: 'claimed', intent } : result;
}
