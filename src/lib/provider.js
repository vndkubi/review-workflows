'use strict';
// What a model provider supports, measured with tiny calls (`arw doctor
// --provider`). Self-hosted models behind codex (BYOK) differ: some cannot
// call tools, some reject structured output, some reject a reasoning effort
// the company did not allow. Each gap becomes a setting to change, never a
// silent degradation in the middle of a review.
const fs = require('node:fs');
const path = require('node:path');
const { ensureDir } = require('./util');

const { validate } = require('./schema');
const { nativeAllowed } = require('./output-policy');
const SCHEMA = { type: 'object', additionalProperties: false, required: ['ok'], properties: { ok: { type: 'boolean' } } };

// run: executor-like function ({ prompt, cwd, attemptDir, model, effort,
// outputSchema, timeoutMs }) -> { ok, output, error_class, error_message }.
// models: the distinct models the run will use. effort: the configured
// CODEX_EFFORT ('managed' = never sent).
async function probeProvider({ run, models, dir, effort }) {
  const checks = [];
  const recommend = {};
  const managed = effort === 'managed';
  for (const model of [...new Set(models.filter(Boolean))]) {
    const base = ensureDir(path.join(dir, model.replace(/[^\w.-]/g, '_')));

    // Tools: the worker must read files with shell commands.
    const token = `arw-probe-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const canary = ensureDir(path.join(base, 'canary'));
    fs.writeFileSync(path.join(canary, 'canary.txt'), `${token}\n`);
    const t = await run({ prompt: 'Use a shell command to read the file canary.txt in the working directory. Reply with exactly its first line and nothing else.', cwd: canary, attemptDir: ensureDir(path.join(base, 'tools')), model, timeoutMs: 180000 });
    if (!t.ok) checks.push([`tools (${model})`, 'FAIL', `${t.error_class}: ${t.error_message}`]);
    else if (!String(t.output).includes(token)) checks.push([`tools (${model})`, 'FAIL', 'the model did not read the file with a shell command: it needs tool (function) calling on the server']);
    else checks.push([`tools (${model})`, 'ok', 'reads files with shell commands']);

    // A provider can support tools and schema separately but suppress tools
    // when constrained decoding is active. Never probe a disabled flag.
    if (!nativeAllowed(model)) {
      checks.push([`structured output (${model})`, 'SKIP', 'native output disabled by configuration']);
    } else {
      const probe = async (name, prompt, schema) => {
        const result = await run({ prompt, cwd: canary, attemptDir: ensureDir(path.join(base, name)), model, outputSchema: schema, timeoutMs: 120000 });
        if (!result.ok) return false;
        try {
          const value = JSON.parse(String(result.output));
          return !validate(schema, schema, value).length && (name === 'schema' ? value.ok === true : result.commands > 0 && value.token === token);
        } catch { return false; }
      };
      const shape = await probe('schema', 'Reply with the JSON object {"ok": true} and nothing else.', SCHEMA);
      checks.push([`structured output (${model})`, shape ? 'ok' : 'WARN', shape ? 'simple schema passed' : 'simple JSON schema failed']);
      let combined = true;
      if (shape && t.ok && String(t.output).includes(token)) {
        combined = await probe('combined', 'Read canary.txt with a shell command and return its first line as the JSON token field.',
          {type:'object', required:['token'], properties:{token:{type:'string'}}, additionalProperties:false});
        checks.push([`tools with schema (${model})`, combined ? 'ok' : 'WARN', combined ? 'read token under schema' : 'could not verify a tool read under schema']);
      }
      if (!shape || !combined) {
        const prior = recommend.CODEX_OUTPUT_SCHEMA_OFF_FOR || process.env.CODEX_OUTPUT_SCHEMA_OFF_FOR;
        recommend.CODEX_OUTPUT_SCHEMA_OFF_FOR = [prior, model].filter(Boolean).join(',');
      }
    }

    // Reasoning effort: never probed when managed.
    if (managed) checks.push([`reasoning effort (${model})`, 'ok', 'managed: never sent; the server default applies']);
    else if (effort) {
      const e = await run({ prompt: 'Reply with the word OK.', cwd: canary, attemptDir: ensureDir(path.join(base, 'effort')), model, effort, timeoutMs: 120000 });
      if (e.ok) checks.push([`reasoning effort "${effort}" (${model})`, 'ok', 'accepted']);
      else {
        checks.push([`reasoning effort "${effort}" (${model})`, 'WARN', `${e.error_class}: ${e.error_message}; set CODEX_EFFORT=managed`]);
        recommend.CODEX_EFFORT = 'managed';
      }
    }
  }
  return { checks, recommend };
}

module.exports = { probeProvider };
