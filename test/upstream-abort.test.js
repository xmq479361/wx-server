const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { streamUpstream, UPSTREAM_ERROR_SSE } = require('../lib/upstream');

const ORIG_FETCH = global.fetch;
const ORIG_ENV = { ...process.env };

describe('streamUpstream abort reasons', () => {
  beforeEach(() => {
    process.env.UPSTREAM_URL = 'http://127.0.0.1:9/v1/chat/completions';
    process.env.UPSTREAM_API_KEY = 'test-key';
    process.env.UPSTREAM_MODEL = 'mock';
  });

  afterEach(() => {
    global.fetch = ORIG_FETCH;
    process.env.UPSTREAM_URL = ORIG_ENV.UPSTREAM_URL;
    process.env.UPSTREAM_API_KEY = ORIG_ENV.UPSTREAM_API_KEY;
    process.env.UPSTREAM_MODEL = ORIG_ENV.UPSTREAM_MODEL;
    if (ORIG_ENV.UPSTREAM_URL === undefined) delete process.env.UPSTREAM_URL;
    if (ORIG_ENV.UPSTREAM_API_KEY === undefined) delete process.env.UPSTREAM_API_KEY;
    if (ORIG_ENV.UPSTREAM_MODEL === undefined) delete process.env.UPSTREAM_MODEL;
  });

  it('pre-header timeout → ok:false timedOut (not pure clientClosed)', async () => {
    global.fetch = async (_url, opts) => {
      await new Promise((_, reject) => {
        const fail = () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        };
        if (opts.signal.aborted) {
          fail();
          return;
        }
        opts.signal.addEventListener('abort', fail, { once: true });
      });
    };

    // Force immediate timeout via already-aborted timeout by stubbing AbortSignal.timeout
    const realTimeout = AbortSignal.timeout;
    AbortSignal.timeout = () => {
      const c = new AbortController();
      c.abort();
      return c.signal;
    };
    try {
      const result = await streamUpstream({
        messages: [{ role: 'user', content: 'hi' }],
        requestId: 't-timeout-pre',
      });
      assert.equal(result.ok, false);
      assert.equal(result.timedOut, true);
      assert.notEqual(result.clientClosed, true);
    } finally {
      AbortSignal.timeout = realTimeout;
    }
  });

  it('pre-header client abort → ok:false clientClosed only', async () => {
    const client = new AbortController();
    global.fetch = async (_url, opts) => {
      client.abort();
      await new Promise((_, reject) => {
        opts.signal.addEventListener(
          'abort',
          () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          },
          { once: true }
        );
        // If already aborted, reject now
        if (opts.signal.aborted) {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        }
      });
    };

    const result = await streamUpstream({
      messages: [{ role: 'user', content: 'hi' }],
      signal: client.signal,
      requestId: 't-client-pre',
    });
    assert.equal(result.ok, false);
    assert.equal(result.clientClosed, true);
    assert.notEqual(result.timedOut, true);
  });

  it('post-header upstream break → upstream_error callback + upstreamFailed', async () => {
    const chunk =
      'data: {"choices":[{"delta":{"content":"你"}}]}\n\n';
    global.fetch = async () => ({
      ok: true,
      status: 200,
      body: {
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(chunk);
          throw new Error('upstream_break');
        },
      },
    });

    let upstreamError = null;
    let ready = false;
    const result = await streamUpstream({
      messages: [{ role: 'user', content: 'hi' }],
      requestId: 't-up-break',
      onReady() {
        ready = true;
      },
      onChunk() {},
      onUpstreamError(line) {
        upstreamError = line;
      },
    });

    assert.equal(ready, true);
    assert.equal(result.ok, true);
    assert.equal(result.upstreamFailed, true);
    assert.equal(upstreamError, UPSTREAM_ERROR_SSE);
    assert.equal(result.clientClosed, false);
    assert.equal(result.timedOut, false);
  });

  it('post-header client abort → no upstream_error pretend-success', async () => {
    const client = new AbortController();
    const chunk =
      'data: {"choices":[{"delta":{"content":"你"}}]}\n\n';
    global.fetch = async () => ({
      ok: true,
      status: 200,
      body: {
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(chunk);
          client.abort();
          // Next iteration / read should see abort
          const err = new Error('aborted');
          err.name = 'AbortError';
          throw err;
        },
      },
    });

    let upstreamError = null;
    const result = await streamUpstream({
      messages: [{ role: 'user', content: 'hi' }],
      signal: client.signal,
      requestId: 't-client-post',
      onReady() {},
      onChunk() {},
      onUpstreamError(line) {
        upstreamError = line;
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.clientClosed, true);
    assert.notEqual(result.timedOut, true);
    assert.notEqual(result.upstreamFailed, true);
    assert.equal(upstreamError, null);
  });
});
