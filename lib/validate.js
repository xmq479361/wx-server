const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function validateChatBody(body) {
  if (!body || typeof body !== 'object') {
    return { ok: false, message: '请求体无效' };
  }
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  if (message.length < 1 || message.length > 2000) {
    return { ok: false, message: '消息长度需为 1～2000 字' };
  }
  if (typeof body.requestId !== 'string' || !UUID_RE.test(body.requestId)) {
    return { ok: false, message: 'requestId 无效' };
  }
  let history = Array.isArray(body.history) ? body.history : [];
  history = history
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .slice(-20)
    .map((m) => ({ role: m.role, content: m.content }));
  return { ok: true, value: { message, requestId: body.requestId, history } };
}

module.exports = { validateChatBody };