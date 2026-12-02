const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { isDuplicateKeyError } = require('../lib/dedup');

function createDedupMockDb({ failRequestIds = new Set() } = {}) {
  const seen = new Set();
  const quotaStore = [];
  let quotaId = 1;
  const command = {
    inc(n) {
      return { __inc: n };
    },
  };
  return {
    command,
    serverDate() {
      return { __serverDate: true };
    },
    collection(name) {
      if (name === 'request_dedup') {
        return {
          async add(doc) {
            const rid = doc.data.requestId;
            if (failRequestIds.has(rid) || seen.has(rid)) {
              const err = new Error('duplicate key error');
              err.errCode = -502005;
              throw err;
            }
            seen.add(rid);
            return { _id: 'dedup-1' };
          },
        };
      }
      if (name === 'user_quota') {
        return {
          where(query) {
            const matched = quotaStore.filter((row) =>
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
            const row = { _id: `q-${quotaId++}`, ...doc.data };
            quotaStore.push(row);
            return { _id: row._id };
          },
          doc(id) {
            return {
              async update(payload) {
                const row = quotaStore.find((r) => r._id === id);
                if (!row) throw new Error('document not found');
                for (const [key, value] of Object.entries(payload.data || {})) {
                  if (value && typeof value === 'object' && '__inc' in value) {
                    row[key] = (Number(row[key]) || 0) + value.__inc;
                  } else {
                    row[key] = value;
                  }
                }
                return { updated: 1 };
              },
            };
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
  };
}

function useMockDb(createDb) {
  delete require.cache[require.resolve('../lib/history')];
  delete require.cache[require.resolve('../lib/dedup')];
  delete require.cache[require.resolve('../lib/quota')];
  const { setDatabaseFactory: setHistoryFactory } = require('../lib/history');
  const { setDatabaseFactory: setDedupFactory } = require('../lib/dedup');
  const { setDatabaseFactory: setQuotaFactory } = require('../lib/quota');

  if (createDb === null) {
    setHistoryFactory(null);
    setDedupFactory(null);
    setQuotaFactory(null);
    return;
  }
  const db = createDb();
  const supply = () => db;
  setHistoryFactory(supply);
  setDedupFactory(supply);
  setQuotaFactory(supply);
}

describe('isDuplicateKeyError', () => {
  it('detects errCode -502005 and message patterns', () => {
    assert.equal(isDuplicateKeyError({ errCode: -502005 }), true);
    assert.equal(isDuplicateKeyError({ message: 'E11000 duplicate key' }), true);
    assert.equal(isDuplicateKeyError({ errMsg: '唯一索引冲突' }), true);
    assert.equal(isDuplicateKeyError(new Error('other')), false);
  });
});

describe('claimRequestId', () => {
  afterEach(() => {
    useMockDb(null);
  });

  it('returns claimed:true and writes request_dedup row', async () => {
    let added;
    useMockDb(() => {
      const mock = createDedupMockDb();
      const inner = mock.collection('request_dedup');
      return {
        serverDate: mock.serverDate.bind(mock),
        collection(name) {
          if (name === 'request_dedup') {
            return {
              async add(doc) {
                added = doc;
                return { _id: '1' };
              },
            };
          }
          return mock.collection(name);
        },
      };
    });

    const { claimRequestId } = require('../lib/dedup');
    const result = await claimRequestId('o1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    assert.deepEqual(result, { claimed: true });
    assert.equal(added.data.openid, 'o1');
    assert.equal(added.data.requestId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    assert.deepEqual(added.data.createdAt, { __serverDate: true });
  });

  it('returns claimed:false on duplicate insert', async () => {
    const rid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    useMockDb(() => createDedupMockDb());

    const { claimRequestId } = require('../lib/dedup');
    const first = await claimRequestId('o1', rid);
    const second = await claimRequestId('o1', rid);

    assert.deepEqual(first, { claimed: true });
    assert.deepEqual(second, { claimed: false });
  });
});

describe('postChat dedup', () => {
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

  it('second POST with same requestId returns 409 and skips upstream', async () => {
    let fetchCount = 0;
    useMockDb(() => createDedupMockDb());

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
    const rid = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const req = {
      body: { message: 'hi', requestId: rid },
      headers: { 'x-debug-openid': 'o-dedup' },
    };

    await postChat(req, createRes());
    const res2 = createRes();
    await postChat(req, res2);

    assert.equal(fetchCount, 1);
    assert.equal(res2.statusCode, 409);
    assert.deepEqual(res2.body, {
      error: {
        code: 'DUPLICATE_REQUEST',
        message: '请求已处理，请勿重复提交',
      },
    });
    const upstreamStarts = logs.filter((l) => l.event === 'upstream_started');
    assert.equal(upstreamStarts.length, 1);
  });
});