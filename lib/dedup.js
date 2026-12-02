const { ensureCloudInit, cloud } = require('./cloud-init');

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

function isDuplicateKeyError(err) {
  if (!err) return false;
  const code = err.errCode ?? err.code;
  if (code === -502005 || code === 'DUPLICATE_KEY') return true;
  const msg = String(err.message || err.errMsg || '');
  return /duplicate|唯一|E11000/i.test(msg);
}

/**
 * Claim requestId before upstream. Unique index conflict → claimed:false.
 * @param {string} openid
 * @param {string} requestId
 * @returns {Promise<{ claimed: true } | { claimed: false }>}
 */
async function claimRequestId(openid, requestId) {
  const db = getDb();
  try {
    await db.collection('request_dedup').add({
      data: {
        requestId,
        openid,
        createdAt: db.serverDate(),
      },
    });
    return { claimed: true };
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      return { claimed: false };
    }
    throw err;
  }
}

module.exports = {
  claimRequestId,
  setDatabaseFactory,
  isDuplicateKeyError,
};