const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { validateChatBody } = require('../lib/validate');

describe('validateChatBody', () => {
  it('rejects empty message', () => {
    const r = validateChatBody({ message: '  ', requestId: '550e8400-e29b-41d4-a716-446655440000' });
    assert.equal(r.ok, false);
  });
  it('accepts valid payload and truncates history to 20 messages', () => {
    const history = Array.from({ length: 24 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: 'x',
    }));
    const r = validateChatBody({
      message: '你好',
      requestId: '550e8400-e29b-41d4-a716-446655440000',
      history,
    });
    assert.equal(r.ok, true);
    assert.equal(r.value.history.length, 20);
  });
});