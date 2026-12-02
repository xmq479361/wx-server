const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

/**
 * In-memory user_quota mock with where/get/add/doc.update + command.inc.
 */
function createQuotaMockDb({ docs = [] } = {}) {
  const store = docs.map((d) => ({ ...d }));
  let idSeq = 1;

  const command = {
    inc(n) {
      return { __inc: n };
    },
  };

  function applyUpdate(target, data) {
    for (const [key, value] of Object.entries(data)) {
      if (value && typeof value === 'object' && '__inc' in value) {
        target[key] = (Number(target[key]) || 0) + value.__inc;
      } else {
        target[key] = value;
      }
    }
  }

  return {
    command,
    serverDate() {
      return { __serverDate: true };
    },
    collection(name) {
      if (name === 'user_quota') {
        return {
          where(query) {
            const matched = store.filter((row) =>
              Object.keys(query).every((k) => row[k] === query[k])
            );
            return {
              limit() {
                return this;
              },
              async get() {
                return { data: matched.map((row) => ({ ...row })) };
              },
            };
          },
          async add(doc) {
            const row = { _id: `q-${idSeq++}`, ...doc.data };
            store.push(row);
            return { _id: row._id };
          },
          doc(id) {
            return {
              async update(payload) {
                const row = store.find((r) => r._id === id);
                if (!row) {
                  const err = new Error('document not found');
                  throw err;
                }
                applyUpdate(row, payload.data || {});
                return { updated: 1 };
              },
            };
          },
        };
      }
      if (name === 'request_dedup') {
        const seen = new Set();
        return {
          async add(doc) {
            const rid = doc.data && doc.data.requestId;
            if (rid && seen.has(rid)) {
              const err = new Error('duplicate key');
              err.errCode = -502005;
              throw err;
            }
            if (rid) seen.add(rid);
            return { _id: 'dedup-1' };
          },
        };
      }
      return {
        where() {
          return this;
        },
        orderBy() {
          return this;
        },
        limit() {
          return this;
        },
        async get() {
          return { data: [] };
        },
        async add() {
          return { _id: 'hist-1' };
        },
      };
    },
    _store: store,
  };
}

function useMockDb(createDb, nowMs) {
  delete require.cache[require.resolve('../lib/history')];
  delete require.cache[require.resolve('../lib/dedup')];
  delete require.cache[require.resolve('../lib/quota')];
  const { setDatabaseFactory: setHistoryFactory } = require('../lib/history');
  const { setDatabaseFactory: setDedupFactory } = require('../lib/dedup');
  const {
    setDatabaseFactory: setQuotaFactory,
    setNowFactory,
  } = require('../lib/quota');

  if (createDb === null) {
    setHistoryFactory(null);
    setDedupFactory(null);
    setQuotaFactory(null);
    setNowFactory(null);
    return;
  }
  const db = createDb();
  const supply = () => db;
  setHistoryFactory(supply);
  setDedupFactory(supply);
  setQuotaFactory(supply);
  if (typeof nowMs === 'number') {
    setNowFactory(() => nowMs);
  } else if (typeof nowMs === 'function') {
    setNowFactory(nowMs);
  } else {
    setNowFactory(null);
  }
}

describe('shanghaiDateKey', () => {
  it('formats Asia/Shanghai calendar day', () => {
    const { shanghaiDateKey } = require('../lib/quota');
    // 2026-12-01 01:00 UTC = 2026-12-01 09:00 Shanghai
    assert.equal(shanghaiDateKey(Date.UTC(2026, 11, 1, 1, 0, 0)), '2026-12-01');
    // 2026-12-01 16:00 UTC = 2026-12-02 00:00 Shanghai
    assert.equal(shanghaiDateKey(Date.UTC(2026, 11, 1, 16, 0, 0)), '2026-12-02');
  });
});

describe('checkAndConsumeQuota', () => {
  afterEach(() => {
    useMockDb(null);
  });

  it('creates first-day doc and allows', async () => {
    const t0 = Date.UTC(2026, 11, 1, 2, 0, 0);
    let db;
    useMockDb(() => {
      db = createQuotaMockDb();
      return db;
    }, t0);

    const { checkAndConsumeQuota, shanghaiDateKey } = require('../lib/quota');
    const result = await checkAndConsumeQuota('o1');
    assert.deepEqual(result, { ok: true });
    assert.equal(db._store.length, 1);
    assert.equal(db._store[0].openid, 'o1');
    assert.equal(db._store[0].dateKey, shanghaiDateKey(t0));
    assert.equal(db._store[0].count, 1);
    assert.equal(db._store[0].minuteCount, 1);
  });

  it('6th request in same minute returns per_minute', async () => {
    const t0 = Date.UTC(2026, 11, 1, 2, 0, 0);
    useMockDb(() => createQuotaMockDb(), t0);

    const { checkAndConsumeQuota } = require('../lib/quota');
    for (let i = 0; i < 5; i += 1) {
      const r = await checkAndConsumeQuota('o-min');
      assert.deepEqual(r, { ok: true });
    }
    const sixth = await checkAndConsumeQuota('o-min');
    assert.deepEqual(sixth, { ok: false, rule: 'per_minute' });
  });

  it('resets minuteCount after 60s window', async () => {
    let now = Date.UTC(2026, 11, 1, 2, 0, 0);
    useMockDb(() => createQuotaMockDb(), () => now);

    const { checkAndConsumeQuota } = require('../lib/quota');
    for (let i = 0; i < 5; i += 1) {
      assert.deepEqual(await checkAndConsumeQuota('o-win'), { ok: true });
    }
    assert.deepEqual(await checkAndConsumeQuota('o-win'), {
      ok: false,
      rule: 'per_minute',
    });

    now += 60_000;
    assert.deepEqual(await checkAndConsumeQuota('o-win'), { ok: true });
  });

  it('101st day request returns per_day', async () => {
    const t0 = Date.UTC(2026, 11, 1, 2, 0, 0);
    const { shanghaiDateKey } = require('../lib/quota');
    const dateKey = shanghaiDateKey(t0);
    useMockDb(
      () =>
        createQuotaMockDb({
          docs: [
            {
              _id: 'day-1',
              openid: 'o-day',
              dateKey,
              count: 100,
              minuteCount: 0,
              minuteStartedAt: new Date(t0 - 120_000),
              lastRequestAt: new Date(t0 - 120_000),
            },
          ],
        }),
      t0
    );

    const { checkAndConsumeQuota } = require('../lib/quota');
    const result = await checkAndConsumeQuota('o-day');
    assert.deepEqual(result, { ok: false, rule: 'per_day' });
  });
});

describe('postChat quota', () => {
  const ORIG_FETCH = global.fetch;
  const ORIG_ENV = { ...process.env };
  let logs;
  let logger;
  let origLog;
  let origLogError;

  beforeEach(() => {
    logs = [];
    logger = require('../lib/logger');
    origLog = logger.log;
    origLogError = logger.logError;
    logger.log = (event, fields) => {
      logs.push({ event, ...fields });
    };
    logger.logError = (fields) => {
      logs.push({ event: 'error', ...fields });
    };

    process.env.UPSTREAM_URL = 'http://127.0.0.1:9/v1/chat/completions';
    process.env.UPSTREAM_API_KEY = 'test-key';
    process.env.UPSTREAM_MODEL = 'mock';
    process.env.NODE_ENV = 'development';
  });

  afterEach(() => {
    global.fetch = ORIG_FETCH;
    useMockDb(null);
    logger.log = origLog;
    logger.logError = origLogError;
    process.env.UPSTREAM_URL = ORIG_ENV.UPSTREAM_URL;
    process.env.UPSTREAM_API_KEY = ORIG_ENV.UPSTREAM_API_KEY;
    process.env.UPSTREAM_MODEL = ORIG_ENV.UPSTREAM_MODEL;
    process.env.NODE_ENV = ORIG_ENV.NODE_ENV;
    if (ORIG_ENV.UPSTREAM_URL === undefined) delete process.env.UPSTREAM_URL;
    if (ORIG_ENV.UPSTREAM_API_KEY === undefined) delete process.env.UPSTREAM_API_KEY;
    if (ORIG_ENV.UPSTREAM_MODEL === undefined) delete process.env.UPSTREAM_MODEL;
    if (ORIG_ENV.NODE_ENV === undefined) delete process.env.NODE_ENV;

    delete require.cache[require.resolve('../routes/chat')];
    delete require.cache[require.resolve('../lib/upstream')];
    delete require.cache[require.resolve('../lib/history')];
    delete require.cache[require.resolve('../lib/dedup')];
    delete require.cache[require.resolve('../lib/quota')];
  });

  function createRes() {
    const res = {
      writableEnded: false,
      writableFinished: false,
      statusCode: 200,
      headers: {},
      body: null,
      writeHead(code, headers) {
        res.statusCode = code;
        res.headers = headers;
      },
      write() {
        return true;
      },
      end() {
        res.writableEnded = true;
        res.writableFinished = true;
      },
      status(code) {
        res.statusCode = code;
        return res;
      },
      json(obj) {
        res.body = obj;
        res.writableEnded = true;
        return res;
      },
      on() {},
      off() {},
    };
    return res;
  }

  it('6th rapid POST returns 429 RATE_LIMITED and skips upstream', async () => {
    const t0 = Date.UTC(2026, 11, 1, 3, 0, 0);
    useMockDb(() => createQuotaMockDb(), t0);

    let fetchCount = 0;
    global.fetch = async () => {
      fetchCount += 1;
      return {
        ok: true,
        status: 200,
        body: {
          async *[Symbol.asyncIterator]() {
            yield Buffer.from(
              'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n'
            );
          },
        },
      };
    };

    const { postChat } = require('../routes/chat');
    const mkReq = (n) => ({
      body: {
        message: 'hi',
        requestId: `dddddddd-dddd-4ddd-8ddd-${String(n).padStart(12, '0')}`,
      },
      headers: { 'x-debug-openid': 'o-quota' },
    });

    for (let i = 0; i < 5; i += 1) {
      await postChat(mkReq(i), createRes());
    }
    const res6 = createRes();
    await postChat(mkReq(5), res6);

    assert.equal(fetchCount, 5);
    assert.equal(res6.statusCode, 429);
    assert.deepEqual(res6.body, {
      error: {
        code: 'RATE_LIMITED',
        message: '请求过于频繁，请稍后重试',
      },
    });
    const rateLogs = logs.filter((l) => l.event === 'rate_limited');
    assert.equal(rateLogs.length, 1);
    assert.equal(rateLogs[0].rule, 'per_minute');
    assert.equal(rateLogs[0].openid, 'o-quota');
  });
});
