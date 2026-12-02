const pkg = require('../package.json');
const { UPSTREAM_TIMEOUT_MS } = require('./upstream');
const { isCloudDbEnabled } = require('./cloud-init');

function maskConfigured(value) {
  return Boolean(value && String(value).trim());
}

function upstreamHost(url) {
  if (!url || typeof url !== 'string') return null;
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

/**
 * Public ops JSON — never include API keys or tokens.
 */
function getServiceInfo() {
  const url = process.env.UPSTREAM_URL;
  const apiKey = process.env.UPSTREAM_API_KEY;
  const model = process.env.UPSTREAM_MODEL || 'gpt-4o-mini';

  return {
    ok: true,
    service: pkg.name || 'wxcloudrun-express',
    version: pkg.version || '0.0.0',
    runtime: {
      node: process.version,
      platform: process.platform,
    },
    endpoints: {
      health: 'GET /',
      info: 'GET /v1/info',
      chat: 'POST /v1/chat',
      count: 'GET|POST /api/count',
    },
    auth: {
      mode: 'x-wx-openid',
      debugOpenIdAllowed:
        process.env.NODE_ENV === 'development' ||
        ['1', 'true', 'yes'].includes(
          String(process.env.ALLOW_DEBUG_OPENID || '')
            .trim()
            .toLowerCase()
        ),
    },
    cloudDb: {
      enabled: isCloudDbEnabled(),
      envConfigured: maskConfigured(process.env.WX_CLOUD_ENV),
    },
    upstream: {
      configured: maskConfigured(url) && maskConfigured(apiKey),
      host: upstreamHost(url),
      model,
      stream: true,
      maxTokens: 2048,
      timeoutMs: UPSTREAM_TIMEOUT_MS,
    },
    limits: {
      messageMaxChars: 2000,
      historyMaxMessages: 20,
      quotaPerMinute: 5,
      quotaPerDay: 100,
    },
    assistant: {
      systemPromptConfigured: maskConfigured(process.env.SYSTEM_PROMPT),
      assistantName:
        String(process.env.ASSISTANT_NAME || '').trim() || '助手',
      historyCacheTtlSec: 60,
    },
  };
}

module.exports = { getServiceInfo };
