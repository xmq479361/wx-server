/**
 * Resolve user openid for 云托管 callContainer requests.
 * Primary: platform-injected x-wx-openid.
 * Debug: x-debug-openid when NODE_ENV=development or ALLOW_DEBUG_OPENID=1.
 */
function headerValue(req, name) {
  if (!req || !req.headers) return null;
  const lower = name.toLowerCase();
  const raw = req.headers[lower] || req.headers[name];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function allowDebugOpenId() {
  if (process.env.NODE_ENV === 'development') return true;
  const flag = String(process.env.ALLOW_DEBUG_OPENID || '')
    .trim()
    .toLowerCase();
  return flag === '1' || flag === 'true' || flag === 'yes';
}

function resolveOpenId(req) {
  const fromWx = headerValue(req, 'x-wx-openid');
  if (fromWx) return { openid: fromWx, source: 'x-wx-openid' };

  if (allowDebugOpenId()) {
    const debug = headerValue(req, 'x-debug-openid');
    if (debug) return { openid: debug, source: 'debug' };
  }

  return { openid: null, source: null };
}

module.exports = { resolveOpenId, allowDebugOpenId };
