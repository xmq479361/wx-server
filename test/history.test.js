const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

function useMockDb(createDb) {
  // Re-require so setDatabaseFactory targets the same module instance as postChat.
  delete require.cache[require.resolve('../lib/history-cache')];
  delete require.cache[require.resolve('../lib/history')];
  delete require.cache[require.resolve('../lib/dedup')];
  delete require.cache[require.resolve('../lib/quota')];
  delete require.cache[require.resolve('../lib/system-prompt')];
  const { setDatabaseFactory: setHistoryFactory } = require('../lib/history');
  const { setDatabaseFactory: setDedupFactory } = require('../lib/dedup');
  const { setDatabaseFactory: setQuotaFactory } = require('../lib/quota');
  const { clearHistoryCache } = require('../lib/history-cache');
  clearHistoryCache();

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

function createMockDb({ rows = [], onAdd, onGet, dedupSeen } = {}) {
  const seen = dedupSeen || new Set();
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
            const rid = doc.data && doc.data.requestId;
            if (rid && seen.has(rid)) {
              const err = new Error('duplicate key');
              err.errCode = -502005;
              throw err;
            }
            if (rid) seen.add(rid);
            return { _id: 'dedup-mock-id' };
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
          if (typeof onGet === 'function') return onGet();
          return { data: rows };
        },
        async add(doc) {
          if (typeof onAdd === 'function') return onAdd(doc);
          return { _id: 'mock-id' };
        },
      };
    },
  };
}

describe('loadRecentMessages', () => {
  afterEach(() => {
    useMockDb(null);
  });

  it('reverses desc rows and expands user/assistant pairs', async () => {
    useMockDb(() =>
      createMockDb({
        rows: [
          { userMessage: 'u2', assistantMessage: 'a2', createdAt: 2 },
          { userMessage: 'u1', assistantMessage: 'a1', createdAt: 1 },
        ],
      })
    );

    const { loadRecentMessages } = require('../lib/history');
    const messages = await loadRecentMessages('o-user', 10);
    assert.deepEqual(messages, [
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'u2' },
      { role: 'assistant', content: 'a2' },
    ]);
  });

  it('skips rows without assistantMessage', async () => {
    useMockDb(() =>
      createMockDb({
        rows: [
          { userMessage: 'ok', assistantMessage: 'yes' },
          { userMessage: 'bad', assistantMessage: null },
          { userMessage: 'missing' },
        ],
      })
    );

    const { loadRecentMessages } = require('../lib/history');
    const messages = await loadRecentMessages('o-user');
    assert.deepEqual(messages, [
      { role: 'user', content: 'ok' },
      { role: 'assistant', content: 'yes' },
    ]);
  });
});

describe('saveTurn', () => {
  afterEach(() => {
    useMockDb(null);
  });

  it('writes truncated userMessage and serverDate createdAt', async () => {
    let added;
    useMockDb(() =>
      createMockDb({
        onAdd(doc) {
          added = doc;
          return { _id: '1' };
        },
      })
    );

    const { saveTurn } = require('../lib/history');
    const long = 'x'.repeat(2500);
    await saveTurn({
      openid: 'o1',
      requestId: '11111111-1111-4111-8111-111111111111',
      userMessage: long,
      assistantMessage: 'hello',
      incomplete: false,
    });

    assert.equal(added.data.openid, 'o1');
    assert.equal(added.data.userMessage.length, 2000);
    assert.equal(added.data.assistantMessage, 'hello');
    assert.equal(added.data.incomplete, false);
    assert.deepEqual(added.data.createdAt, { __serverDate: true });
  });

  it('persists incomplete:true', async () => {
    let added;
    useMockDb(() =>
      createMockDb({
        onAdd(doc) {
          added = doc;
          return { _id: '1' };
        },
      })
    );

    const { saveTurn } = require('../lib/history');
    await saveTurn({
      openid: 'o1',
      requestId: '22222222-2222-4222-8222-222222222222',
      userMessage: 'hi',
      assistantMessage: 'partial',
      incomplete: true,
    });

    assert.equal(added.data.incomplete, true);
  });
});

describe('chat route history priority + save policy', () => {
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

    // Keep history.js cached so setDatabaseFactory stays on the same instance chat uses.
    delete require.cache[require.resolve('../routes/chat')];
    delete require.cache[require.resolve('../lib/upstream')];
    delete require.cache[require.resolve('../lib/history')];
    delete require.cache[require.resolve('../lib/dedup')];
    delete require.cache[require.resolve('../lib/quota')];
  });

  function createRes() {
    const socketHandlers = { close: [] };
    const socket = {
      once(ev, fn) {
        if (ev === 'close') socketHandlers.close.push(fn);
      },
      removeListener(ev, fn) {
        if (ev === 'close') {
          socketHandlers.close = socketHandlers.close.filter((f) => f !== fn);
        }
      },
      emit(ev) {
        if (ev === 'close') {
          for (const fn of socketHandlers.close.slice()) fn();
        }
      },
    };
    const res = {
      writableEnded: false,
      writableFinished: false,
      statusCode: 200,
      headers: {},
      body: null,
      socket,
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

  function mockOkSse(content) {
    global.fetch = async () => ({
      ok: true,
      status: 200,
      body: {
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(
            `data: {"choices":[{"delta":{"content":${JSON.stringify(content)}}}]}\n\ndata: [DONE]\n\n`
          );
        },
      },
    });
  }

  it('uses request history when non-empty (skips DB load)', async () => {
    let dbGets = 0;
    useMockDb(() =>
      createMockDb({
        onGet() {
          dbGets += 1;
          return { data: [{ userMessage: 'db-u', assistantMessage: 'db-a' }] };
        },
        onAdd() {
          return { _id: '1' };
        },
      })
    );

    let upstreamMessages;
    global.fetch = async (_url, opts) => {
      upstreamMessages = JSON.parse(opts.body).messages;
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
    const res = createRes();
    await postChat(
      {
        body: {
          message: 'now',
          requestId: '33333333-3333-4333-8333-333333333333',
          history: [
            { role: 'user', content: 'req-u' },
            { role: 'assistant', content: 'req-a' },
          ],
        },
        headers: { 'x-debug-openid': 'o-test' },
      },
      res
    );

    assert.equal(dbGets, 0);
    const { getSystemPromptMessage } = require('../lib/system-prompt');
    assert.deepEqual(upstreamMessages, [
      getSystemPromptMessage(),
      { role: 'user', content: 'req-u' },
      { role: 'assistant', content: 'req-a' },
      { role: 'user', content: 'now' },
    ]);
    assert.ok(logs.some((l) => l.event === 'history_saved' && l.saved === true));
  });

  it('loads DB history when request history empty', async () => {
    let dbGets = 0;
    useMockDb(() =>
      createMockDb({
        onGet() {
          dbGets += 1;
          return {
            data: [{ userMessage: 'db-u', assistantMessage: 'db-a' }],
          };
        },
        onAdd() {
          return { _id: '1' };
        },
      })
    );

    let upstreamMessages;
    global.fetch = async (_url, opts) => {
      upstreamMessages = JSON.parse(opts.body).messages;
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
    const res = createRes();
    await postChat(
      {
        body: {
          message: 'now',
          requestId: '44444444-4444-4444-8444-444444444444',
          history: [],
        },
        headers: { 'x-debug-openid': 'o-test' },
      },
      res
    );

    assert.equal(dbGets, 1);
    const { getSystemPromptMessage } = require('../lib/system-prompt');
    assert.deepEqual(upstreamMessages, [
      getSystemPromptMessage(),
      { role: 'user', content: 'db-u' },
      { role: 'assistant', content: 'db-a' },
      { role: 'user', content: 'now' },
    ]);
  });

  it('second loadRecentMessages hits cache (no second DB get)', async () => {
    let dbGets = 0;
    useMockDb(() =>
      createMockDb({
        onGet() {
          dbGets += 1;
          return {
            data: [{ userMessage: 'db-u', assistantMessage: 'db-a' }],
          };
        },
      })
    );
    const { loadRecentMessages } = require('../lib/history');
    const first = await loadRecentMessages('o-cache');
    const second = await loadRecentMessages('o-cache');
    assert.equal(dbGets, 1);
    assert.deepEqual(first, second);
    assert.deepEqual(first, [
      { role: 'user', content: 'db-u' },
      { role: 'assistant', content: 'db-a' },
    ]);
  });

  it('does not saveTurn on client close', async () => {
    let adds = 0;
    useMockDb(() =>
      createMockDb({
        onAdd() {
          adds += 1;
          return { _id: '1' };
        },
      })
    );

    global.fetch = async () => ({
      ok: true,
      status: 200,
      body: {
        async *[Symbol.asyncIterator]() {
          await new Promise((r) => setTimeout(r, 30));
          yield Buffer.from(
            'data: {"choices":[{"delta":{"content":"x"}}]}\n\n'
          );
        },
      },
    });

    const { postChat } = require('../routes/chat');
    const res = createRes();

    const origWriteHead = res.writeHead.bind(res);
    res.writeHead = (...args) => {
      origWriteHead(...args);
      res.writableFinished = false;
      queueMicrotask(() => res.socket.emit('close'));
    };

    await postChat(
      {
        body: {
          message: 'now',
          requestId: '55555555-5555-4555-8555-555555555555',
        },
        headers: { 'x-debug-openid': 'o-test' },
      },
      res
    );

    assert.equal(adds, 0);
    assert.ok(!logs.some((l) => l.event === 'history_saved'));
  });

  it('saveTurn incomplete:true on upstream_error path', async () => {
    let added;
    useMockDb(() =>
      createMockDb({
        onAdd(doc) {
          added = doc;
          return { _id: '1' };
        },
      })
    );

    global.fetch = async () => ({
      ok: true,
      status: 200,
      body: {
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(
            'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'
          );
          throw new Error('upstream broken');
        },
      },
    });

    const { postChat } = require('../routes/chat');
    const res = createRes();
    await postChat(
      {
        body: {
          message: 'now',
          requestId: '66666666-6666-4666-8666-666666666666',
        },
        headers: { 'x-debug-openid': 'o-test' },
      },
      res
    );

    assert.ok(added);
    assert.equal(added.data.incomplete, true);
    assert.equal(added.data.assistantMessage, 'hi');
    assert.ok(
      logs.some(
        (l) =>
          l.event === 'history_saved' && l.saved === true && l.incomplete === true
      )
    );
  });

  it('logs history_saved saved:false when write fails (does not throw)', async () => {
    useMockDb(() =>
      createMockDb({
        onAdd() {
          throw new Error('db write failed');
        },
      })
    );

    mockOkSse('ok');

    const { postChat } = require('../routes/chat');
    const res = createRes();
    await postChat(
      {
        body: {
          message: 'now',
          requestId: '77777777-7777-4777-8777-777777777777',
        },
        headers: { 'x-debug-openid': 'o-test' },
      },
      res
    );

    assert.equal(res.statusCode, 200);
    assert.ok(res.writableEnded);
    assert.ok(
      logs.some((l) => l.event === 'history_saved' && l.saved === false)
    );
  });
});
