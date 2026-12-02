const DEFAULT_TTL_MS = 60_000;
const MAX_ENTRIES = 128;

/** @type {Map<string, { messages: Array<{role:string,content:string}>, expiresAt: number }>} */
const store = new Map();

function cloneMessages(messages) {
  return (Array.isArray(messages) ? messages : []).map((m) => ({
    role: m.role,
    content: m.content,
  }));
}

/**
 * @param {string} openid
 * @param {{ now?: number }} [opts]
 * @returns {Array<{role:string,content:string}> | null}
 */
function getCachedHistory(openid, opts = {}) {
  if (!openid || typeof openid !== 'string') return null;
  const entry = store.get(openid);
  if (!entry) return null;
  const now = opts.now != null ? opts.now : Date.now();
  if (now >= entry.expiresAt) {
    store.delete(openid);
    return null;
  }
  return cloneMessages(entry.messages);
}

/**
 * @param {string} openid
 * @param {Array<{role:string,content:string}>} messages
 * @param {{ ttlMs?: number, now?: number }} [opts]
 */
function setCachedHistory(openid, messages, opts = {}) {
  if (!openid || typeof openid !== 'string') return;
  const ttlMs =
    opts.ttlMs != null && Number(opts.ttlMs) > 0
      ? Number(opts.ttlMs)
      : DEFAULT_TTL_MS;
  const now = opts.now != null ? opts.now : Date.now();
  if (store.size >= MAX_ENTRIES && !store.has(openid)) {
    const oldest = store.keys().next().value;
    if (oldest != null) store.delete(oldest);
  }
  store.set(openid, {
    messages: cloneMessages(messages),
    expiresAt: now + ttlMs,
  });
}

function invalidateHistory(openid) {
  if (!openid) return;
  store.delete(openid);
}

/** Test-only */
function clearHistoryCache() {
  store.clear();
}

module.exports = {
  getCachedHistory,
  setCachedHistory,
  invalidateHistory,
  clearHistoryCache,
  DEFAULT_TTL_MS,
  MAX_ENTRIES,
};
