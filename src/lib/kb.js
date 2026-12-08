'use strict';
// Curated repository knowledge bank (config/projects/<owner>/<name>/kb/)
// combined with 0-token distilled run knowledge (knowledge.js).
// Rendered strictly as non-citable ORIENTATION for review workers — never
// authority or evidence.
const fs = require('node:fs');
const path = require('node:path');
const { ROOT, envInt, readJsonIfExists } = require('./util');

const REPO_SLUG = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

// Normalize frozen context changed files: handles both string paths and
// { status, path } objects cleanly (preventing "[object Object]" mismatches).
function normalizeChangedPaths(changedFiles) {
  if (!Array.isArray(changedFiles)) return [];
  const out = [];
  for (const f of changedFiles) {
    if (typeof f === 'string' && f.trim()) out.push(f.replace(/\\/g, '/').trim());
    else if (f && typeof f === 'object' && typeof f.path === 'string' && f.path.trim()) out.push(f.path.replace(/\\/g, '/').trim());
  }
  return [...new Set(out)];
}

function globToRegex(pattern) {
  const norm = String(pattern || '').replace(/\\/g, '/').trim();
  let re = '^';
  for (let i = 0; i < norm.length; i += 1) {
    if (norm[i] === '*' && norm[i + 1] === '*') {
      if (norm[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (norm[i] === '*') {
      re += '[^/]*';
    } else if (norm[i] === '?') {
      re += '[^/]';
    } else {
      re += norm[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  re += '$';
  return new RegExp(re);
}

function globMatch(pattern, filePath) {
  if (!pattern || pattern === '*' || pattern === '**') return true;
  return globToRegex(pattern).test(String(filePath || '').replace(/\\/g, '/'));
}

// Parse lightweight YAML-like frontmatter at top of a curated KB markdown file:
// ---
// topic: Payment Ledger
// paths: src/billing/**, src/payments/*.java
// ---
function parseFrontmatter(raw) {
  const text = String(raw || '').replace(/\r\n/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!m) return { meta: {}, body: text.trim() };
  const meta = {};
  for (const line of m[1].split('\n')) {
    const kv = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line.trim());
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    const val = kv[2].trim();
    if (key === 'paths') {
      const cleaned = val.replace(/^\[|\]$/g, '');
      meta.paths = cleaned
        .split(',')
        .map((s) => s.trim().replace(/^["']|["']$/g, ''))
        .filter(Boolean);
    } else {
      meta[key] = val.replace(/^["']|["']$/g, '');
    }
  }
  return { meta, body: m[2].trim() };
}

function kbDirFor(repo, projectsRoot = path.join(ROOT, 'config', 'projects')) {
  if (!repo || !REPO_SLUG.test(String(repo))) return null;
  const [owner, name] = String(repo).split('/');
  return path.join(projectsRoot, owner, name, 'kb');
}

function loadCuratedKb(repo, { projectsRoot = path.join(ROOT, 'config', 'projects') } = {}) {
  const dir = kbDirFor(repo, projectsRoot);
  if (!dir || !fs.existsSync(dir)) return [];
  const entries = [];

  // Optional structured kb.json ontology
  const jsonFile = path.join(dir, 'kb.json');
  const structured = readJsonIfExists(jsonFile, null);
  const items = Array.isArray(structured) ? structured : structured && Array.isArray(structured.entries) ? structured.entries : [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const topic = String(item.topic || item.name || 'Domain Note').trim();
    const paths = Array.isArray(item.paths) ? item.paths.map(String) : [];
    const lines = [];
    if (item.summary) lines.push(String(item.summary).trim());
    if (Array.isArray(item.invariants) && item.invariants.length) {
      lines.push(...item.invariants.map((inv) => `- Invariant: ${String(inv).trim()}`));
    }
    if (lines.length) entries.push({ source: 'kb.json', topic, paths, body: lines.join('\n') });
  }

  // Curated markdown notes under kb/*.md
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.md')).sort()) {
    try {
      const raw = fs.readFileSync(path.join(dir, name), 'utf8');
      const { meta, body } = parseFrontmatter(raw);
      if (!body) continue;
      entries.push({
        source: name,
        topic: meta.topic || name.replace(/\.md$/i, ''),
        paths: Array.isArray(meta.paths) ? meta.paths : [],
        body,
      });
    } catch {
      /* ignore unreadable note */
    }
  }
  return entries;
}

function matchesAnyPath(patterns, filePaths) {
  if (!patterns || !patterns.length) return true; // repo-wide entry
  if (!filePaths.length) return false;
  return patterns.some((pat) => filePaths.some((fp) => globMatch(pat, fp)));
}

function renderKbOrientation({ repo, changedFiles = [], distilled = null, rejected = [], projectsRoot, maxChars } = {}) {
  const cap = maxChars !== undefined ? Number(maxChars) : envInt('ARW_KB_MAX_CHARS', 8000);
  if (cap <= 0) return '';
  const files = normalizeChangedPaths(changedFiles);
  const curated = loadCuratedKb(repo, projectsRoot ? { projectsRoot } : undefined).filter((e) => matchesAnyPath(e.paths, files));

  const sections = [];
  if (curated.length) {
    const blocks = curated.map((e) => `### ${e.topic}${e.paths.length ? ` (${e.paths.join(', ')})` : ''}\n${e.body}`);
    sections.push(`## Curated Domain Ontology\n${blocks.join('\n\n')}`);
  }

  if (distilled && typeof distilled === 'object') {
    const fileSet = new Set(files);
    const matchingHotspots = Object.entries(distilled.defect_hotspots || {})
      .filter(([p]) => !fileSet.size || fileSet.has(p))
      .sort((a, b) => (b[1].count || 0) - (a[1].count || 0))
      .slice(0, 10);
    const matchingChains = (distilled.call_chains || [])
      .filter((c) => !fileSet.size || fileSet.has(c.from_path) || fileSet.has(c.to_path))
      .slice(0, 12);
    const matchingRules = (distilled.domain_rules || [])
      .filter((r) => !fileSet.size || !r.path || fileSet.has(r.path))
      .slice(0, 10);
    const codes = (distilled.result_codes || []).slice(0, 20);

    const distLines = [];
    if (matchingHotspots.length) {
      distLines.push('**Prior Defect Hotspots (from validated runs):**');
      for (const [p, info] of matchingHotspots) {
        distLines.push(`- \`${p}\`: ${info.count} standing defect(s) across ${info.runs || 1} run(s) [${(info.severities || []).join(', ')}]`);
      }
    }
    if (matchingRules.length) {
      distLines.push('**Prior Standing Findings / Invariants:**');
      for (const r of matchingRules) {
        distLines.push(`- [${r.severity}] ${r.path ? `\`${r.path}\`: ` : ''}${r.title}`);
      }
    }
    if (matchingChains.length) {
      distLines.push('**Recurring Architecture Call Chains:**');
      for (const c of matchingChains) {
        distLines.push(`- \`${c.from_path}\` (${c.from_symbol}) -> \`${c.to_path}\` (${c.to_symbol})`);
      }
    }
    if (codes.length) {
      distLines.push(`**Known Result / Error Codes:** ${codes.join(', ')}`);
    }
    if (distLines.length) {
      sections.push(`## Distilled Repository Memory (0-token, ${distilled.runs_distilled || 0} run(s))\n${distLines.join('\n')}`);
    }
  }

  const rejList = Array.isArray(rejected)
    ? rejected
      .filter((e) => e && ['false_positive', 'wontfix_style', 'out_of_scope'].includes(e.kind || 'false_positive'))
      .map((e) => {
        const p = e.anchor && e.anchor.path ? String(e.anchor.path).replace(/\\/g, '/') : null;
        return { e, p, touched: Boolean(p && files.includes(p)) };
      })
      .sort((a, b) => (b.touched - a.touched) || String(b.e.at || '').localeCompare(String(a.e.at || '')))
      .slice(0, 8)
    : [];
  if (rejList.length) {
    const rejLines = rejList.map(({ e, p }) => {
      const kind = e.kind || 'false_positive';
      const reason = String(e.reason || '').replace(/\s+/g, ' ').trim().slice(0, 140);
      return `- [${kind}] ${p ? `\`${p}\`: ` : ''}${String(e.title || '').slice(0, 120)}${reason ? ` — reason: ${reason}` : ''}`;
    });
    sections.push(`## Previously rejected false-positive patterns (orientation — verify before suppressing)\n${rejLines.join('\n')}`);
  }

  if (!sections.length) return '';
  const header =
    '# PRODUCT KNOWLEDGE BANK\n(Orientation only — NEVER cite this block as authority or evidence; verify every assumption directly in the reviewed code at head.)\n\n';
  const body = sections.join('\n\n');
  const full = `${header}${body}`;
  return full.length > cap ? `${full.slice(0, cap - 24)}\n... (knowledge bank truncated)` : full;
}

module.exports = {
  normalizeChangedPaths,
  globMatch,
  parseFrontmatter,
  loadCuratedKb,
  renderKbOrientation,
};
