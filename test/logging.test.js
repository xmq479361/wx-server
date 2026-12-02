const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

function useMockDb(createDb) {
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

function createMockDb({ onAdd } = {}) {
  const quotaStore = [];
  let quotaId = 1;
  const seen = new Set();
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
        async add(doc) {
          if (typeof onAdd === 'function') return onAdd(doc);
          return { _id: 'mock-id' };
        },
      };
    },
  };
}

describe('logger sanitize', () => {
  it('strips message/apiKey/Authorization and truncates stack to 500', () => {
    const lines = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (s) => lines.push(JSON.parse(s));
    console.error = (s) => lines.push(JSON.parse(s));
    try {
      const { log, logError } = require('../lib/logger');
      log('request_received', {
        requestId: 'rid',
        message: 'SECRET_USER_TEXT',
        messageLength: 16,
        apiKey: 'sk-secret',
        Authorization: 'Bearer sk-secret',
      });
      logError({
        requestId: 'rid',
        code: 'X',
        content: 'SECRET_AI',
        stack: 'y'.repeat(600),
      });
    } finally {
      console.log = origLog;
      console.error = origErr;
    }

    const info = lines.find((l) => l.event === 'request_received');
    assert.ok(info);
    assert.equal(info.messageLength, 16);
    assert.equal(info.message, undefined);
    assert.equal(info.apiKey, undefined);
    assert.equal(info.Authorization, undefined);

    const err = lines.find((l) => l.event === 'error');
    assert.ok(err);
    assert.equal(err.content, undefined);
    assert.equal(err.stack.length, 500);
  });
});

describe('postChat structured logging (§7)', () => {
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
    process.env.UPSTREAM_MODEL = 'mock-model';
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
      chunks: [],
      socket,
      writeHead(code, headers) {
        res.statusCode = code;
        res.headers = headers;
      },
      write(chunk) {
        res.chunks.push(chunk);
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

  const RID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  it('happy path emits request_received → upstream_started → stream_completed → history_saved', async () => {
    useMockDb(() => createMockDb());
    global.fetch = async () => ({
      ok: true,
      status: 200,
      body: {
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(
            'data: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata: [DONE]\n\n'
          );
        },
      },
    });

    const { postChat } = require('../routes/chat');
    const res = createRes();
    await postChat(
      {
        body: {
          message: 'hello-world',
          requestId: RID,
          history: [
            { role: 'user', content: 'u1' },
            { role: 'assistant', content: 'a1' },
          ],
        },
        headers: { 'x-debug-openid': 'o-log' },
      },
      res
    );

    const received = logs.find((l) => l.event === 'request_received');
    assert.ok(received);
    assert.equal(received.openid, 'o-log');
    assert.equal(received.requestId, RID);
    assert.equal(received.messageLength, 'hello-world'.length);
    assert.equal(received.historyRounds, 1);

    const started = logs.find((l) => l.event === 'upstream_started');
    assert.ok(started);
    assert.equal(started.requestId, RID);
    assert.equal(started.upstreamModel, 'mock-model');
    assert.equal(typeof started.timeoutMs, 'number');

    const completed = logs.find((l) => l.event === 'stream_completed');
    assert.ok(completed);
    assert.equal(completed.requestId, RID);
    assert.equal(typeof completed.totalChunks, 'number');
    assert.ok(completed.totalChunks >= 1);
    assert.equal(completed.assistantChars, 2);
    assert.equal(typeof completed.durationMs, 'number');

    const saved = logs.find((l) => l.event === 'history_saved');
    assert.ok(saved);
    assert.equal(saved.requestId, RID);
    assert.equal(saved.saved, true);
    assert.equal(saved.incomplete, false);

    // No full message body / API key in any captured fields.
    for (const entry of logs) {
      assert.equal(entry.message, undefined);
      assert.equal(entry.apiKey, undefined);
      assert.equal(entry.Authorization, undefined);
      assert.equal(entry.content, undefined);
    }
  });

  it('client close → stream_aborted + no history_saved', async () => {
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
            'data: {"choices":[{"delta":{"content":"部"}}]}\n\n'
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
      // Simulate client/proxy dropping the socket after SSE headers.
      queueMicrotask(() => res.socket.emit('close'));
    };

    await postChat(
      {
        body: { message: 'now', requestId: RID },
        headers: { 'x-debug-openid': 'o-log' },
      },
      res
    );

    assert.equal(adds, 0);
    assert.ok(!logs.some((l) => l.event === 'history_saved'));
    const aborted = logs.find((l) => l.event === 'stream_aborted');
    assert.ok(aborted);
    assert.equal(aborted.requestId, RID);
    assert.ok(
      aborted.reason === 'client_close' ||
        aborted.reason === 'client_close_before_headers' ||
        aborted.reason === 'socket_close'
    );
    assert.equal(typeof aborted.partialChars, 'number');
  });

  it('invalid upstream URL → stream_aborted + error with requestId, no save', async () => {
    let adds = 0;
    useMockDb(() =>
      createMockDb({
        onAdd() {
          adds += 1;
          return { _id: '1' };
        },
      })
    );

    global.fetch = async () => {
      throw new Error('getaddrinfo ENOTFOUND bad.upstream.invalid');
    };

    const { postChat } = require('../routes/chat');
    const res = createRes();
    await postChat(
      {
        body: { message: 'now', requestId: RID },
        headers: { 'x-debug-openid': 'o-log' },
      },
      res
    );

    assert.equal(res.statusCode, 502);
    assert.equal(adds, 0);
    assert.ok(!logs.some((l) => l.event === 'history_saved'));

    const aborted = logs.find((l) => l.event === 'stream_aborted');
    assert.ok(aborted);
    assert.equal(aborted.requestId, RID);
    assert.equal(aborted.reason, 'upstream_failed');
    assert.equal(aborted.partialChars, 0);

    const err = logs.find(
      (l) => l.event === 'error' && l.code === 'UPSTREAM_UNAVAILABLE'
    );
    assert.ok(err);
    assert.equal(err.requestId, RID);
  });

  it('mid-stream upstream break → upstream_error SSE + stream_aborted + incomplete save', async () => {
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
    const { UPSTREAM_ERROR_SSE } = require('../lib/upstream');
    const res = createRes();
    await postChat(
      {
        body: { message: 'now', requestId: RID },
        headers: { 'x-debug-openid': 'o-log' },
      },
      res
    );

    const sseText = res.chunks.map(String).join('');
    assert.ok(sseText.includes('upstream_error') || sseText.includes(UPSTREAM_ERROR_SSE.trim()));

    const aborted = logs.find((l) => l.event === 'stream_aborted');
    assert.ok(aborted);
    assert.equal(aborted.requestId, RID);
    assert.equal(aborted.reason, 'upstream_failed');
    assert.equal(aborted.partialChars, 2);

    assert.ok(added);
    assert.equal(added.data.incomplete, true);
    assert.ok(
      logs.some(
        (l) =>
          l.event === 'history_saved' &&
          l.requestId === RID &&
          l.saved === true &&
          l.incomplete === true
      )
    );
  });
});
