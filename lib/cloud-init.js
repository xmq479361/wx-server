const cloud = require('wx-server-sdk');

let initialized = false;

const DEFAULT_CLOUD_ENV = 'prod-d0gur3j1k23f91102';

/**
 * Set DISABLE_CLOUD_DB=1 to skip history/quota/dedup entirely.
 */
function isCloudDbEnabled() {
  const flag = String(process.env.DISABLE_CLOUD_DB || '')
    .trim()
    .toLowerCase();
  if (flag === '1' || flag === 'true' || flag === 'yes') return false;
  return true;
}

/**
 * Init wx-server-sdk once for 云托管.
 * Prefer WX_CLOUD_ENV; default to the deployed 云开发 env from the migration spec.
 */
function ensureCloudInit() {
  if (initialized) return cloud;
  try {
    const env =
      process.env.WX_CLOUD_ENV ||
      cloud.DYNAMIC_CURRENT_ENV ||
      DEFAULT_CLOUD_ENV;
    cloud.init({ env });
    initialized = true;
  } catch {
    // local / unit tests without cloud env
  }
  return cloud;
}

module.exports = { ensureCloudInit, cloud, isCloudDbEnabled, DEFAULT_CLOUD_ENV };
