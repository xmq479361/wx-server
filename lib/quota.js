const { ensureCloudInit, cloud } = require('./cloud-init');

const PER_MINUTE_LIMIT = 5;
const PER_DAY_LIMIT = 100;
const MINUTE_MS = 60_000;

/** @type {null | (() => any)} */
let dbFactory = null;
/** @type {null | (() => number)} */
let nowFactory = null;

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

/** Test-only: inject clock (ms). Pass null to restore. */
function setNowFactory(factory) {
  nowFactory = factory;
}

function nowMs() {
  if (typeof nowFactory === 'function') {
    return nowFactory();
  }
  return Date.now();
}

/**
 * YYYY-MM-DD in Asia/Shanghai (locked; avoids UTC midnight boundary).
 * @param {number} [ms]
 * @returns {string}
 */
function shanghaiDateKey(ms = nowMs()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(ms));
  const y = parts.find((p) => p.type === 'year').value;
  const m = parts.find((p) => p.type === 'month').value;
  const d = parts.find((p) => p.type === 'day').value;
  return `${y}-${m}-${d}`;
}

function toMs(value) {
  if (value == null) return 0;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'string' || typeof value === 'number') {
    const t = new Date(value).getTime();
    return Number.isFinite(t) ? t : 0;
  }
  return 0;
}

/**
 * Check and consume user quota (same doc: count + minuteCount/minuteStartedAt).
 * @param {string} openid
 * @returns {Promise<{ ok: true } | { ok: false, rule: 'per_minute' | 'per_day' }>}
 */
async function checkAndConsumeQuota(openid) {
  const db = getDb();
  const _ = db.command;
  const now = nowMs();
  const dateKey = shanghaiDateKey(now);
  const lastRequestAt = new Date(now);

  const { data } = await db
    .collection('user_quota')
    .where({ openid, dateKey })
    .limit(1)
    .get();

  const doc = Array.isArray(data) && data.length ? data[0] : null;

  if (!doc) {
    await db.collection('user_quota').add({
      data: {
        openid,
        dateKey,
        count: 1,
        lastRequestAt,
        minuteCount: 1,
        minuteStartedAt: lastRequestAt,
      },
    });
    return { ok: true };
  }

  const dayCount = Number(doc.count) || 0;
  if (dayCount >= PER_DAY_LIMIT) {
    return { ok: false, rule: 'per_day' };
  }

  const minuteStartedAtMs = toMs(doc.minuteStartedAt);
  const inMinuteWindow =
    minuteStartedAtMs > 0 && now - minuteStartedAtMs < MINUTE_MS;
  const minuteCount = Number(doc.minuteCount) || 0;

  if (inMinuteWindow && minuteCount >= PER_MINUTE_LIMIT) {
    return { ok: false, rule: 'per_minute' };
  }

  const docId = doc._id;
  if (inMinuteWindow) {
    await db.collection('user_quota').doc(docId).update({
      data: {
        count: _.inc(1),
        lastRequestAt,
        minuteCount: minuteCount + 1,
      },
    });
  } else {
    await db.collection('user_quota').doc(docId).update({
      data: {
        count: _.inc(1),
        lastRequestAt,
        minuteCount: 1,
        minuteStartedAt: lastRequestAt,
      },
    });
  }

  return { ok: true };
}

module.exports = {
  checkAndConsumeQuota,
  shanghaiDateKey,
  setDatabaseFactory,
  setNowFactory,
  PER_MINUTE_LIMIT,
  PER_DAY_LIMIT,
};
