'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Only the host can select a payment destination. Do not import profiles,
// auth commands, headers, MCP settings or any other user TOML.
function paymentProvider(env = process.env, home = env.CODEX_HOME || path.join(os.homedir(), '.codex')) {
  const mode = env.ARW_PAYMENT_PROVIDER || 'default';
  if (mode === 'default') return null;
  if (mode !== 'byok') throw Error('Invalid ARW_PAYMENT_PROVIDER');
  let config;
  try {
    const file = path.join(home, 'arw-payment.json');
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 4096) throw Error();
    config = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (Object.keys(config).sort().join(',') !== 'base_url,env_key') throw Error();
    const { base_url, env_key } = config;
    if (typeof env_key !== 'string' || !/^[A-Z][A-Z0-9_]*_API_KEY$/.test(env_key)) throw Error();
    const url = new URL(base_url);
    if (typeof base_url !== 'string' || !/^https:\/\/[a-zA-Z0-9.-]+(:\d+)?(\/[\w.-]+)*\/?$/.test(base_url) ||
        (url.href !== base_url && url.href !== base_url + '/')) throw Error();
  } catch {
    throw Error('Invalid payment BYOK configuration. Check arw-payment.json in the user Codex home');
  }
  return config;
}

function paymentKey(provider, env = process.env) {
  const key = env[provider.env_key];
  if (!key || /\s/.test(key)) throw Error('Missing or invalid payment BYOK key. Set the environment variable named by env_key');
  return key;
}

module.exports = { paymentProvider, paymentKey };
