export const BUCHA_NOTICE_MS = 15 * 60_000;
const ANCHORS = 64;
const MAX_NOTICE_TEXT = 1024;
const validText = text => typeof text === 'string' && text.length <= MAX_NOTICE_TEXT && !!text.trim();
const causes = ['order', 'local'];
const active = state => state === 'active' || state === 'partial';
const restricted = state => causes.some(cause => active(state[cause]));
const clearanceCause = kind => kind === 'cancelled' ? 'order' : 'local';

export function seedBucha(legacy, evidence, anchors, notice) {
  const state = { order: legacy, local: 'unknown', notices: {},
    anchors: anchors.map(({ hash, at, restricted }) => ({ hash, at, causes: restricted.includes('bucha') ? ['order'] : [] })) };
  if (evidence) {
    observeBucha(state, evidence, 0, notice.observed, notice.source.attentionHash, notice.anchor);
    state.notices = {};
  }
  return state;
}

export function observeBucha(state, evidence, generation, at, hash, anchor) {
  const stored = state.anchors.find(item => item.hash === hash);
  if (evidence.scoped) {
    const applicable = causes.filter(cause => active(evidence[cause]?.state));
    state.anchors = [...state.anchors.filter(item => item !== stored),
      { hash, at: anchor, causes: [...new Set([...(stored?.causes ?? []), ...applicable])] }].slice(-ANCHORS);
  }
  const addedAnchor = evidence.scoped && !stored;
  const wasRestricted = restricted(state);
  const previouslyLocal = active(state.local);
  if (wasRestricted && evidence.blocked && !causes.some(cause => active(evidence[cause]?.state ?? state[cause]))) return addedAnchor;
  const closed = causes.filter(cause => active(state[cause]) && evidence[cause]?.state === 'normal');
  let changed = false;
  for (const cause of causes) {
    const next = evidence[cause];
    if (!next || next.state === state[cause]) continue;
    changed = true;
    state[cause] = next.state;
    if (active(next.state)) state.notices[cause] = { kind: cause, generation, at };
    else delete state.notices[cause];
  }
  if (restricted(state)) delete state.notices.clear;
  else if (wasRestricted) {
    const kind = previouslyLocal ? evidence.repaired ? 'repaired' : 'schedules' : 'cancelled';
    state.notices.clear = { kind, generation, at };
  }
  if (closed.length) {
    state.anchors = state.anchors.filter(item => !item.causes.some(cause => closed.includes(cause))
      || !item.causes.every(cause => state[cause] === 'normal'));
  }
  return changed || addedAnchor;
}

export function buchaView(state, evidence, freshUntil, at, previous) {
  const notices = [];
  for (const [key, notice] of Object.entries(state.notices)) {
    const cause = key === 'clear' ? clearanceCause(notice.kind) : key;
    if (!evidence || evidence.blocked && key === 'clear' || evidence[cause]?.state !== state[cause]
      || at >= notice.at + BUCHA_NOTICE_MS) continue;
    const until = Math.min(evidence[cause].until, freshUntil, notice.at + BUCHA_NOTICE_MS);
    if (until <= at) continue;
    const saved = previous?.notices.find(item => item.kind === notice.kind && item.generation === notice.generation);
    const validUntil = saved?.validUntil > at && saved.validUntil < until ? saved.validUntil : until;
    const view = { ...notice, validUntil };
    if (key !== 'clear') {
      const { text } = evidence[cause];
      const withContext = evidence.context && evidence.context + '\n\n' + text;
      view.text = validText(withContext) ? withContext : text;
    }
    notices.push(view);
  }
  const isRestricted = restricted(state);
  return { restricted: isRestricted, notices,
    ...(!isRestricted && notices.length && validText(evidence.context) && { recoveryContext: evidence.context }) };
}

export function validBuchaCheckpoint({ bucha, emergency, generation, logicalAt }, published) {
  const view = emergency.bucha;
  if (bucha === undefined) return view === undefined;
  if (!bucha?.notices || typeof bucha.notices !== 'object' || Array.isArray(bucha.notices)
    || !Array.isArray(bucha.anchors) || bucha.anchors.length > ANCHORS
    || new Set(bucha.anchors.map(anchor => anchor.hash)).size !== bucha.anchors.length
    || bucha.anchors.some(anchor => typeof anchor.hash !== 'string' || !/^[a-f0-9]{64}$/.test(anchor.hash)
      || !Number.isSafeInteger(anchor.at) || anchor.at < 0 || anchor.at > logicalAt || !Array.isArray(anchor.causes)
      || anchor.causes.some(cause => !causes.includes(cause)))
    || !causes.every(cause => active(bucha[cause]) || ['normal', 'unknown'].includes(bucha[cause]))
    || view?.restricted !== restricted(bucha) || !Array.isArray(view.notices)
    || view.recoveryContext !== undefined && (view.restricted || view.notices.length !== 1 || !validText(view.recoveryContext))) return false;
  const stored = Object.entries(bucha.notices);
  if (!stored.every(([key, notice]) => notice && Number.isSafeInteger(notice.generation)
    && notice.generation > 0 && notice.generation <= generation
    && Number.isSafeInteger(notice.at) && notice.at >= 0 && notice.at <= logicalAt
    && (key === 'clear' ? !view.restricted && ['cancelled', 'repaired', 'schedules'].includes(notice.kind)
      : causes.includes(key) && active(bucha[key]) && notice.kind === key))) return false;
  return new Set(view.notices.map(notice => notice.kind)).size === view.notices.length
    && view.notices.every(({ validUntil, text, ...notice }) => Number.isSafeInteger(validUntil) && validUntil > published
      && validUntil <= notice.at + BUCHA_NOTICE_MS
      && (causes.includes(notice.kind) ? validText(text) : text === undefined)
      && stored.some(([, saved]) => JSON.stringify(saved) === JSON.stringify(notice)));
}
