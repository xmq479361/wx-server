const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

describe('system-prompt', () => {
  const prevPrompt = process.env.SYSTEM_PROMPT;
  const prevName = process.env.ASSISTANT_NAME;

  beforeEach(() => {
    delete process.env.SYSTEM_PROMPT;
    delete process.env.ASSISTANT_NAME;
    delete require.cache[require.resolve('../lib/system-prompt')];
  });

  afterEach(() => {
    if (prevPrompt === undefined) delete process.env.SYSTEM_PROMPT;
    else process.env.SYSTEM_PROMPT = prevPrompt;
    if (prevName === undefined) delete process.env.ASSISTANT_NAME;
    else process.env.ASSISTANT_NAME = prevName;
    delete require.cache[require.resolve('../lib/system-prompt')];
  });

  it('returns default concise polite Chinese persona', () => {
    const { getSystemPromptMessage } = require('../lib/system-prompt');
    const msg = getSystemPromptMessage();
    assert.equal(msg.role, 'system');
    assert.match(msg.content, /简洁/);
    assert.match(msg.content, /礼貌/);
    assert.match(msg.content, /少废话/);
  });

  it('SYSTEM_PROMPT overrides default', () => {
    process.env.SYSTEM_PROMPT = '自定义人设ABC';
    delete require.cache[require.resolve('../lib/system-prompt')];
    const { getSystemPromptMessage } = require('../lib/system-prompt');
    assert.deepEqual(getSystemPromptMessage(), {
      role: 'system',
      content: '自定义人设ABC',
    });
  });

  it('ASSISTANT_NAME substitutes placeholder in default', () => {
    process.env.ASSISTANT_NAME = '小云';
    delete require.cache[require.resolve('../lib/system-prompt')];
    const { getSystemPromptMessage } = require('../lib/system-prompt');
    assert.match(getSystemPromptMessage().content, /小云/);
    assert.doesNotMatch(getSystemPromptMessage().content, /\{\{ASSISTANT_NAME\}\}/);
  });
});
