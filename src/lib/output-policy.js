'use strict';
// Scope the prompt to this attempt. Concurrent workers may use different models.
const { AsyncLocalStorage } = require('node:async_hooks');
const promptScope = new AsyncLocalStorage();

function exclusions() {
  const names = (process.env.CODEX_OUTPUT_SCHEMA_OFF_FOR || '').split(',').map(s => s.trim().toLowerCase());
  return [...new Set(names.filter(Boolean))].sort();
}
function nativeEnabled() {
  return process.env.CODEX_OUTPUT_SCHEMA === '1';
}
function nativeAllowed(model, executor = process.env.ARW_EXECUTOR || 'codex') {
  return executor.trim().toLowerCase() !== 'copilot' && nativeEnabled() &&
    !exclusions().includes(String(model || process.env.CODEX_MODEL || '').trim().toLowerCase());
}
function completionMode() {
  return process.env.ARW_PACKET_COMPLETION === 'targeted' ? 'targeted' : 'legacy';
}

module.exports = { nativeEnabled, nativeAllowed, exclusions, completionMode, promptScope };
