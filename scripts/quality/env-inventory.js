'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { ENV_SETTINGS } = require('../../src/lib/settings');
const { main } = require('./m4-report');
const root = path.resolve(__dirname, '../..');
const groups = ['core_user_facing', 'runtime_tuning', 'static_analysis', 'experimental_opt_in',
  'eval_benchmark', 'legacy_or_low_ref'];

function countTokens(text) {
  const counts = new Map();
  for (const [token] of text.matchAll(/\b[A-Z][A-Z0-9_]*\b/g)) counts.set(token, (counts.get(token) || 0) + 1);
  return counts;
}

function* files(file) {
  // Do not inspect local credentials, private project configs or links out of the tree.
  if (['config/projects', 'config/repos.json', 'config/mcp.json'].includes(file)) return;
  const abs = path.join(root, file);
  const stat = fs.lstatSync(abs);
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(abs).sort()) yield* files(file + '/' + name);
  } else if (stat.isFile()) yield file;
}

function bucket({ key, group, default: fallback }, code) {
  if (/^ARW_EVAL_/.test(key)) return 'eval_benchmark';
  if (!code || /LEGACY|DEPRECATED/.test(key)) return 'legacy_or_low_ref';
  if (['jira', 'mcp', 'automation'].includes(group) ||
      /^(?:CODEX_MODEL|CODEX_PROFILE|CODEX_EFFORT|ARW_(?:EXECUTOR|PRESET|REVIEW_MODE|OUTPUT_LANGUAGE|WORKERS|MAX_CALLS|MAX_INPUT_TOKENS))$/.test(key)) return 'core_user_facing';
  if (group === 'static') return 'static_analysis';
  if (group === 'review' && ['off', 'shadow', false, '0'].includes(fallback)) return 'experimental_opt_in';
  return 'runtime_tuning';
}

function buildReport() {
  const refs = new Map(ENV_SETTINGS.map(s => [s.key, {}]));
  for (const base of ['src', 'test', 'docs', 'README.md', 'AGENTS.md', 'config', '.env.example']) {
    for (const file of files(base)) {
      const data = fs.readFileSync(path.join(root, file));
      if (data.includes(0)) continue;
      for (const [token, count] of countTokens(data.toString('utf8'))) {
        if (refs.has(token)) refs.get(token)[file] = count;
      }
    }
  }
  const buckets = Object.fromEntries(groups.map(g => [g, 0]));
  const rows = ENV_SETTINGS.map(setting => {
    const { key } = setting;
    const by_file = refs.get(key);
    const names = Object.keys(by_file);
    const code = names.filter(f => /^src\/.*\.(?:js|java|mjs|cjs|ts)$/.test(f) && f !== 'src/lib/settings.js');
    const docs = names.filter(f => /^(?:docs\/|README\.md$|AGENTS\.md$|\.env\.example$)/.test(f));
    const lifecycle = bucket(setting, code.length);
    buckets[lifecycle]++;
    return { key, bucket: lifecycle, files: names.length, references: Object.values(by_file).reduce((a,b) => a+b, 0),
      code_files: code.length, doc_files: docs.length, by_file };
  });
  return { total: rows.length, buckets, rows, zero_code: rows.filter(r => !r.code_files).map(r => r.key),
    undocumented: rows.filter(r => !r.doc_files).map(r => r.key) };
}
function render(r) {
  return ['# ENV_SETTINGS inventory — ' + r.total, '',
    'Exact token counts include comments, tests and the registry. Code counts exclude settings.js. Dynamic references may be missed.',
    'Docs include docs/, README.md, AGENTS.md and .env.example. Private config, symlinks and binary files excluded.',
    'Bucket priority: eval prefix, zero code or legacy, user controls, static group, off/shadow review options, remaining tuning.',
    '', ...Object.entries(r.buckets).map(([k,v]) => '- ' + k + ': ' + v),
    '', '## No code references outside settings.js', '', r.zero_code.join(', ') || 'None',
    '', '## Missing documentation', '', r.undocumented.join(', ') || 'None',
    '', 'Key | Bucket | Files | References | Code files | Doc files', '---|---|---|---|---|---',
    ...r.rows.map(x => [x.key,x.bucket,x.files,x.references,x.code_files,x.doc_files].join(' | '))].join('\n');
}
if (require.main === module) main(buildReport, render);
module.exports = { buildReport, countTokens };
