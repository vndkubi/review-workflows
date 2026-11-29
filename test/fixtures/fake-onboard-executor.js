'use strict';
// A stand-in for codex for `arw project onboard` smoke tests, loaded through
// ARW_EXECUTOR_MODULE: the synthesis cites README.md:1, and takes a moment
// (a real model call is an async gap between two questions).
const SYNTHESIS = { profile: { summary: 'A tiny repository.', modules: [], flows: [], invariants: [], hot_spots: [] }, viewpoints: [] };

module.exports = async function fakeOnboardExecutor({ prompt }) {
  await new Promise((r) => setTimeout(r, 300));
  const output = /ONBOARD JOB: synthesis/.test(prompt) ? JSON.stringify(SYNTHESIS) : JSON.stringify({ status: 'skip', diagnosis: 'nothing to build', scope_note: '' });
  return { ok: true, output, exit_code: 0, elapsed_ms: 300, usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 }, turns: 1, commands: 0, error_class: null, error_message: null, model: 'fake', prompt_bytes: prompt.length };
};
