const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { resolveOpenId, allowDebugOpenId } = require('../lib/identity');

describe('resolveOpenId', () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevAllow = process.env.ALLOW_DEBUG_OPENID;

  afterEach(() => {
    process.env.NODE_ENV = prevNodeEnv;
    if (prevAllow === undefined) delete process.env.ALLOW_DEBUG_OPENID;
    else process.env.ALLOW_DEBUG_OPENID = prevAllow;
  });

  it('reads x-wx-openid', () => {
    const r = resolveOpenId({ headers: { 'x-wx-openid': ' o123 ' } });
    assert.equal(r.openid, 'o123');
    assert.equal(r.source, 'x-wx-openid');
  });

  it('returns null without openid', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.ALLOW_DEBUG_OPENID;
    const r = resolveOpenId({ headers: {} });
    assert.equal(r.openid, null);
  });

  it('allows x-debug-openid in development', () => {
    process.env.NODE_ENV = 'development';
    const r = resolveOpenId({ headers: { 'x-debug-openid': 'dbg' } });
    assert.equal(r.openid, 'dbg');
    assert.equal(r.source, 'debug');
  });

  it('allows x-debug-openid when ALLOW_DEBUG_OPENID=1', () => {
    process.env.NODE_ENV = 'production';
    process.env.ALLOW_DEBUG_OPENID = '1';
    assert.equal(allowDebugOpenId(), true);
    const r = resolveOpenId({ headers: { 'x-debug-openid': 'dbg2' } });
    assert.equal(r.openid, 'dbg2');
  });

  it('rejects debug openid in production without flag', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.ALLOW_DEBUG_OPENID;
    const r = resolveOpenId({ headers: { 'x-debug-openid': 'dbg' } });
    assert.equal(r.openid, null);
  });
});
