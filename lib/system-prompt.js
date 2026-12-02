const DEFAULT_ASSISTANT_NAME = '助手';

const DEFAULT_TEMPLATE = [
  '你是{{ASSISTANT_NAME}}，一个简洁、礼貌的对话助手。',
  '回答直接、少废话；默认使用中文（用户使用其他语言时跟随用户）。',
  '不确定时如实说明，不编造事实。',
].join('');

/**
 * Build the system message prepended to every upstream chat request.
 * SYSTEM_PROMPT (non-empty) fully overrides the default template.
 * ASSISTANT_NAME replaces {{ASSISTANT_NAME}} in the default (default: 助手).
 */
function getSystemPromptMessage() {
  const override = String(process.env.SYSTEM_PROMPT || '').trim();
  if (override) {
    return { role: 'system', content: override };
  }
  const name =
    String(process.env.ASSISTANT_NAME || '').trim() || DEFAULT_ASSISTANT_NAME;
  const content = DEFAULT_TEMPLATE.replace(/\{\{ASSISTANT_NAME\}\}/g, name);
  return { role: 'system', content };
}

module.exports = {
  getSystemPromptMessage,
  DEFAULT_TEMPLATE,
  DEFAULT_ASSISTANT_NAME,
};
