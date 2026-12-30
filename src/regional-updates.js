const MAX_BYTES = 1024 * 1024;
const positive = value => Number.isInteger(value) && value > 0 && value <= 0x7fffffff;

async function getUpdates(token, request, offset) {
  const limit = offset === undefined ? 100 : 1;
  const response = await request('https://api.telegram.org/bot' + token + '/getUpdates', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ offset, limit, timeout: 1, allowed_updates: ['channel_post', 'edited_channel_post'] }),
  });
  if (response.status !== 200 || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type'))
    || Number(response.headers.get('content-length')) > MAX_BYTES) {
    await response.body?.cancel();
    throw new Error();
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_BYTES) throw new Error();
    chunks.push(chunk);
  }
  const { ok, result } = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  if (ok !== true || !Array.isArray(result) || result.length > limit
    || result.some(item => !positive(item?.update_id) || !positive(item.update_id + 1))) throw new Error();
  result.sort((a, b) => a.update_id - b.update_id);
  if (result.some((item, i) => i && item.update_id === result[i - 1].update_id)) throw new Error();
  return result;
}

function announcements(updates, channels) {
  const posts = [];
  const conflicts = new Set();
  for (const update of updates) {
    const edited = update.edited_channel_post !== undefined;
    if (edited && update.channel_post !== undefined) continue;
    const message = edited ? update.edited_channel_post : update.channel_post;
    const { chat, sender_chat: sender, message_id: id, date, edit_date: edit, text, caption } = message ?? {};
    const source = channels.get(chat?.id);
    if (!source || chat.type !== 'channel' || typeof chat.username !== 'string'
      || chat.username.toLowerCase() !== (source === 'dtek' ? 'dtek_ua' : 'ukrenergo')
      || sender !== undefined && (sender?.type !== 'channel' || sender.id !== chat.id)
      || message.forward_origin || message.is_automatic_forward || message.via_bot
      || !positive(id) || !positive(date) || edited !== (edit !== undefined)
      || edited && (!positive(edit) || edit <= date)
      || text !== undefined && caption !== undefined) continue;
    const body = text ?? caption;
    if (typeof body !== 'string' || !body.trim() || body.length > 4096) continue;
    const publishedAt = date * 1000;
    const editedAt = edited ? edit * 1000 : undefined;
    // An inconsistent identity cannot select a winner by transport order.
    if (posts.some(p => p.source === source && p.id === id && (p.publishedAt !== publishedAt
      || p.editedAt === editedAt && p.text !== body))) conflicts.add(source);
    posts.push({ source, id, publishedAt, ...(edited && { editedAt }), text: body });
  }
  return posts.filter(p => !conflicts.has(p.source));
}

// A dedicated reader has one consumer. Leave the page unconfirmed until the guarded publication succeeds.
export async function readRegionalUpdates(env, request = fetch) {
  const { REGIONAL_BOT_TOKEN: token, DTEK_CHANNEL_ID: dtek, UKRENERGO_CHANNEL_ID: ukrenergo } = env;
  if (!token && !dtek && !ukrenergo) return {};
  const channels = new Map();
  for (const [source, id] of [['dtek', dtek], ['ukrenergo', ukrenergo]]) {
    // Broadcast channel IDs use the Bot API dialog range. https://core.telegram.org/api/bots/ids
    const pin = Number(id);
    if (String(pin) === id && Number.isInteger(pin) && pin < -1000000000000 && pin >= -1997852516352) channels.set(pin, source);
  }
  if (!/^[1-9]\d*:[A-Za-z0-9_-]+$/.test(token) || !channels.size || dtek === ukrenergo) {
    console.warn('Regional reader configuration invalid.');
    return {};
  }
  try {
    const updates = await getUpdates(token, request);
    // A healthy empty poll can establish the silent baseline without a building observation.
    if (!updates.length) return { announcements: [] };
    const offset = updates.at(-1).update_id + 1;
    const posts = announcements(updates, channels);
    return {
      announcements: posts.length ? posts : undefined,
      async acknowledge() {
        try { await getUpdates(token, request, offset); }
        catch { console.warn('Regional acknowledgement unavailable. Updates may repeat.'); }
      },
    };
  } catch {
    console.warn('Regional updates unavailable.');
    return {};
  }
}
