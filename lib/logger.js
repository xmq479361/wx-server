/** Keys that must never appear in structured logs (spec §7). */
const SENSITIVE_KEYS = new Set([
  'message',
  'content',
  'messages',
  'userMessage',
  'assistantMessage',
  'apiKey',
  'api_key',
  'authorization',
  'Authorization',
  'UPSTREAM_API_KEY',
]);

function sanitize(fields) {
  const out = {};
  for (const [key, value] of Object.entries(fields || {})) {
    if (SENSITIVE_KEYS.has(key)) continue;
    out[key] = value;
  }
  return out;
}

function log(event, fields = {}) {
  console.log(JSON.stringify({ event, ts: Date.now(), ...sanitize(fields) }));
}

function logError(fields = {}) {
  const clean = sanitize(fields);
  const stack = clean.stack ? String(clean.stack).slice(0, 500) : undefined;
  console.error(
    JSON.stringify({ event: 'error', ts: Date.now(), ...clean, stack })
  );
}

module.exports = { log, logError };
