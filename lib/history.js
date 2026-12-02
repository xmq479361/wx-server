const { ensureCloudInit, cloud } = require('./cloud-init');
const {
  getCachedHistory,
  setCachedHistory,
  invalidateHistory,
} = require('./history-cache');

/** @type {null | (() => any)} */
let dbFactory = null;

function getDb() {
  if (typeof dbFactory === 'function') {
    return dbFactory();
  }
  ensureCloudInit();
  return cloud.database();
}

/** Test-only: inject a database factory. Pass null to restore. */
function setDatabaseFactory(factory) {
  dbFactory = factory;
}

/**
 * Load recent chat turns for openid and expand to OpenAI-style messages.
 * @param {string} openid
 * @param {number} [limitRounds=10]
 * @returns {Promise<Array<{role: string, content: string}>>}
 */
async function loadRecentMessages(openid, limitRounds = 10) {
  const rounds = Math.max(1, Math.min(Number(limitRounds) || 10, 10));
  const cached = getCachedHistory(openid);
  if (cached) {
    return cached;
  }

  const db = getDb();
  const { data } = await db
    .collection('chat_history')
    .where({ openid })
    .orderBy('createdAt', 'desc')
    .limit(rounds)
    .get();

  const rows = Array.isArray(data) ? data.slice().reverse() : [];
  const messages = [];
  for (const row of rows) {
    if (!row || typeof row.assistantMessage !== 'string') {
      continue;
    }
    if (typeof row.userMessage === 'string') {
      messages.push({ role: 'user', content: row.userMessage });
    }
    messages.push({ role: 'assistant', content: row.assistantMessage });
  }
  setCachedHistory(openid, messages);
  return messages;
}

/**
 * Persist one user/assistant turn. Caller must catch write failures.
 * @param {{
 *   openid: string,
 *   requestId: string,
 *   userMessage: string,
 *   assistantMessage: string,
 *   incomplete?: boolean,
 * }} turn
 */
async function saveTurn({
  openid,
  requestId,
  userMessage,
  assistantMessage,
  incomplete,
}) {
  const db = getDb();
  const truncatedUser =
    typeof userMessage === 'string' ? userMessage.slice(0, 2000) : '';
  const assistant =
    typeof assistantMessage === 'string' ? assistantMessage : '';

  await db.collection('chat_history').add({
    data: {
      openid,
      requestId,
      userMessage: truncatedUser,
      assistantMessage: assistant,
      incomplete: Boolean(incomplete),
      createdAt: db.serverDate(),
    },
  });
  invalidateHistory(openid);
}

module.exports = {
  loadRecentMessages,
  saveTurn,
  setDatabaseFactory,
};
