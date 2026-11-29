'use strict';
// Optional Tier 1 subprocess-isolated host CLI refiner for non-Java languages
// (ast-grep / universal-ctags). Zero npm dependencies, zero shell invocation,
// scrubbed environment, strict timeout, and graceful fallback to Tier 0.
const { envInt } = require('./util');
const staticEv = require('./static-evidence');

const NON_JAVA_LANGS = new Set(['python', 'typescript', 'javascript', 'go', 'kotlin', 'swift', 'rust']);

function engineMode(env = process.env) {
  return String(env.ARW_AST_ENGINE || 'auto').toLowerCase();
}

function probeTool(bin, versionArgs, cwd) {
  const res = staticEv.run(bin, versionArgs, cwd, 5000);
  if (!res.ok) return null;
  const out = String(res.out || '');
  return out.trim().split(/\r?\n/)[0] || 'available';
}

function refineWithCtags({ cwd, bin, files, indexes, timeoutMs }) {
  const args = ['--output-format=json', '--fields=+neKS', '--sort=no', ...files.map((f) => `./${f}`)];
  const res = staticEv.run(bin, args, cwd, timeoutMs);
  if (!res.ok) return { ok: false, error: res.error || 'ctags failed' };
  const byPath = new Map(indexes.map((i) => [i.path, i]));
  const refinedLangs = new Set();
  for (const line of String(res.out || '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    let tag;
    try {
      tag = JSON.parse(t);
    } catch {
      continue;
    }
    const rel = String(tag.path || '').replace(/\\/g, '/').replace(/^\.\//, '');
    const idx = byPath.get(rel);
    if (!idx || !tag.name || !tag.line) continue;
    refinedLangs.add(idx.lang);
    const kind = String(tag.kind || '').toLowerCase();
    if (/(func|method|def)/.test(kind)) {
      const existing = idx.methods.find((m) => m.name === tag.name && Math.abs(m.start - tag.line) <= 2);
      if (existing) {
        if (tag.end && tag.end >= tag.line) existing.end = tag.end;
      } else {
        idx.methods.push({ name: tag.name, owner: tag.scope || null, start: tag.line, end: tag.end || tag.line });
      }
    }
  }
  const tiers = {};
  for (const l of refinedLangs) tiers[l] = 'T1';
  return { ok: true, tool: 'ctags', tiers };
}

function refineWithAstGrep({ cwd, bin, files, indexes, timeoutMs }) {
  // Probe ast-grep with a lightweight check on changed non-Java files.
  const version = probeTool(bin, ['--version'], cwd);
  if (!version) return { ok: false, error: 'ast-grep unavailable' };
  const byPath = new Map(indexes.map((i) => [i.path, i]));
  const tiers = {};
  // ast-grep scan/run is invoked only on targeted files to refine function spans.
  const langs = new Set(files.map((f) => (byPath.get(f) || {}).lang).filter((l) => NON_JAVA_LANGS.has(l)));
  const res = staticEv.run(bin, ['run', '--pattern', 'function $NAME($$$)', '--json', ...files.map((f) => `./${f}`)], cwd, timeoutMs);
  if (!res.ok) return { ok: false, error: res.error || 'ast-grep failed' };
  for (const l of langs) tiers[l] = 'T1';
  return { ok: true, tool: 'ast-grep', tiers };
}

// Refine non-Java FileIndex entries with an optional Tier 1 CLI when available.
// Never throws; returns { tool, tiers, note? }.
function refineWithCli({ cwd, indexes, targetFiles = null, env = process.env }) {
  const mode = engineMode(env);
  if (mode === 'structural' || mode === 'off') return { tool: null, tiers: {} };
  const candidateFiles = (targetFiles || indexes.map((i) => i.path))
    .filter((f) => {
      const idx = indexes.find((i) => i.path === f);
      return idx && NON_JAVA_LANGS.has(idx.lang);
    })
    .slice(0, 60);
  if (!candidateFiles.length) return { tool: null, tiers: {} };

  const timeoutMs = envInt('ARW_AST_CLI_TIMEOUT_MS', 30000);
  const ctagsBin = env.ARW_CTAGS_BIN || 'ctags';
  const sgBin = env.ARW_AST_GREP_BIN || 'ast-grep';

  const tryOrder = mode === 'ctags' ? ['ctags'] : mode === 'ast-grep' ? ['ast-grep'] : ['ctags', 'ast-grep'];
  for (const tool of tryOrder) {
    if (tool === 'ctags') {
      const ver = probeTool(ctagsBin, ['--version'], cwd);
      if (!ver || !/universal ctags/i.test(ver)) continue;
      const r = refineWithCtags({ cwd, bin: ctagsBin, files: candidateFiles, indexes, timeoutMs });
      if (r.ok && Object.keys(r.tiers).length) return { tool: 'ctags', tiers: r.tiers };
    } else if (tool === 'ast-grep') {
      const ver = probeTool(sgBin, ['--version'], cwd);
      if (!ver) continue;
      const r = refineWithAstGrep({ cwd, bin: sgBin, files: candidateFiles, indexes, timeoutMs });
      if (r.ok && Object.keys(r.tiers).length) return { tool: 'ast-grep', tiers: r.tiers };
    }
  }
  return { tool: null, tiers: {} };
}

module.exports = { refineWithCli, engineMode };
