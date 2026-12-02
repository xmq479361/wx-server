const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

describe('history-cache', () => {
  beforeEach(() => {
    delete require.cache[require.resolve('../lib/history-cache')];
  });

  it('get returns null on miss', () => {
    const cache = require('../lib/history-cache');
    assert.equal(cache.getCachedHistory('o1'), null);
  });

  it('set then get returns a copy of messages', () => {
    const cache = require('../lib/history-cache');
    const messages = [
      { role: 'user', content: 'u' },
      { role: 'assistant', content: 'a' },
    ];
    cache.setCachedHistory('o1', messages);
    const hit = cache.getCachedHistory('o1');
    assert.deepEqual(hit, messages);
    hit.push({ role: 'user', content: 'x' });
    assert.deepEqual(cache.getCachedHistory('o1'), messages);
  });

  it('invalidate clears entry', () => {
    const cache = require('../lib/history-cache');
    cache.setCachedHistory('o1', [{ role: 'user', content: 'u' }]);
    cache.invalidateHistory('o1');
    assert.equal(cache.getCachedHistory('o1'), null);
  });

  it('expires after ttl', async () => {
    const cache = require('../lib/history-cache');
    cache.setCachedHistory('o1', [{ role: 'user', content: 'u' }], {
      ttlMs: 20,
      now: 1000,
    });
    assert.ok(cache.getCachedHistory('o1', { now: 1010 }));
    assert.equal(cache.getCachedHistory('o1', { now: 1030 }), null);
  });
});
