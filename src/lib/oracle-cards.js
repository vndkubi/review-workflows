'use strict';
// Positive-Evidence Symbolic Oracle (A6 — Asymmetric Trust):
// NEVER auto-dismisses findings from missing graph edges.
// Emits ONLY positive counter-evidence cards backed by exact `file:line`
// citations (DB UNIQUE/NOT NULL/FK constraints, @Version/Pessimistic Lock,
// @ExceptionHandler mappings, SecurityFilterChain global guards) to help W3
// blind red-team verify counter-claims quickly without guessing.
const fs = require('node:fs');
const path = require('node:path');
const { toSnakeCase } = require('./schema-reader');

function enabled(env = process.env) {
  return String((env && env.ARW_ORACLE_CARDS) || 'on').trim().toLowerCase() !== 'off';
}

function defaultReadFile(checkout, rel) {
  if (!checkout || !rel) return null;
  try {
    const abs = path.join(checkout, rel);
    return fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null;
  } catch {
    return null;
  }
}

function buildPositiveOracleCards({ finding, staticData = null, flowData = null, checkout = null, readFileText = null, maxChars = 1200 } = {}) {
  if (!enabled() || !finding) return { cards: [], text: '' };
  const read = readFileText || ((rel) => defaultReadFile(checkout, rel));
  const codeEvs = (finding.evidence || []).filter((e) => e && e.kind === 'code' && !e.repo);
  const paths = [...new Set(codeEvs.map((e) => String(e.path || '').replace(/\\/g, '/')).filter(Boolean))];
  const hay = `${finding.title || ''} ${finding.asis || ''} ${finding.tobe || ''} ${(finding.impact || '')} ${codeEvs.map((e) => e.quote || '').join(' ')}`;
  const hayLow = hay.toLowerCase();
  const hayCompact = hayLow.replace(/_/g, '');

  const cards = [];
  const seen = new Set();
  const pushCard = (card) => {
    const k = `${card.kind}\0${card.path}\0${card.line}\0${card.title}`;
    if (seen.has(k) || cards.length >= 6) return;
    seen.add(k);
    cards.push(card);
  };

  // 1. Positive DB constraint matches (UNIQUE / NOT NULL / FOREIGN KEY / CHECK)
  const dbConstraints = (staticData && staticData.db_schema && !staticData.db_schema.skipped && Array.isArray(staticData.db_schema.constraints))
    ? staticData.db_schema.constraints
    : [];
  const entityNames = new Set();
  for (const p of paths) {
    const base = path.posix.basename(p, path.posix.extname(p)).replace(/(?:Service|Impl|Repository|Controller|Resource|Mapper|Dto|DTO)$/i, '');
    if (base.length >= 3) {
      entityNames.add(toSnakeCase(base));
      entityNames.add(base.toLowerCase());
    }
  }
  for (const c of dbConstraints) {
    const tbl = String(c.table || '').toLowerCase();
    const tblCompact = tbl.replace(/_/g, '');
    const tableMatches = (tbl && (hayLow.includes(tbl) || hayCompact.includes(tblCompact)))
      || [...entityNames].some((e) => tbl.includes(e) || e.includes(tblCompact));
    const colMatches = (c.columns || []).some((col) => {
      const cl = col.toLowerCase();
      return cl.length >= 3 && (hayLow.includes(cl) || hayCompact.includes(cl.replace(/_/g, '')));
    });
    if (!tableMatches && !colMatches) continue;
    if (c.kind === 'not_null' && !/\b(null|nullable|notnull|notblank|notempty|missing|required)\b/i.test(hay)) continue;
    if (c.kind === 'unique' && !/\b(duplicate|unique|idempoten|constraint|race|concurrent|double|repeat)\b/i.test(hay) && !colMatches) continue;
    pushCard({
      kind: 'db_constraint',
      title: `DB ${c.kind.toUpperCase()} on ${c.table}(${(c.columns || []).join(', ')})`,
      path: c.path,
      line: c.line || 1,
      detail: `${c.kind.toUpperCase()} ${c.table}(${(c.columns || []).join(', ')})${c.ref_table ? ` -> ${c.ref_table}${c.on_delete ? ` ON DELETE ${c.on_delete}` : ''}` : ''}`,
    });
  }

  // 2. Optimistic / pessimistic locking or atomic UPDATE on concurrency/race claims
  if (/\b(race|concurrent|concurrency|lost update|toctou|oversell|over-sell|double|atomic|stale|lock)\b/i.test(hay)) {
    const candidateFiles = new Set(paths);
    const calleeList = (staticData && staticData.callees && Array.isArray(staticData.callees.cards)) ? staticData.callees.cards : [];
    for (const cc of calleeList) {
      if (cc && cc.location) {
        const m = /^(?:\[[^\]]+\]\s+)?([^:\s]+):/.exec(cc.location);
        if (m) candidateFiles.add(m[1]);
      }
    }
    for (const rel of candidateFiles) {
      const txt = read(rel);
      if (!txt) continue;
      const lines = txt.replace(/\r\n/g, '\n').split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const ln = lines[i];
        if (/@Version\b|@Lock\s*\(\s*LockModeType\.\w+|SELECT\s+[^;]*\bFOR\s+UPDATE\b|@Modifying\b/i.test(ln)) {
          pushCard({
            kind: 'lock_guard',
            title: 'Concurrency / lock guard in referenced code',
            path: rel,
            line: i + 1,
            detail: ln.trim().slice(0, 140),
          });
          break;
        }
      }
    }
  }

  // 3. Global @ExceptionHandler match when finding claims unhandled exception / 500
  if (/\b(exception|throw|unhandled|500|400|404|409|status\s*code|error\s*response|map)\b/i.test(hay)) {
    const mappers = (staticData && staticData.implicit_spec && staticData.implicit_spec.negative_guardrails && staticData.implicit_spec.negative_guardrails.exception_mappers) || [];
    const thrown = [...hay.matchAll(/\b([A-Z][A-Za-z0-9_]*Exception)\b/g)].map((m) => m[1]);
    for (const mp of mappers) {
      const txt = read(mp.path);
      if (!txt) {
        pushCard({ kind: 'exception_handler', title: 'Global exception mapper exists', path: mp.path, line: mp.line || 1, detail: mp.detail || '@ControllerAdvice' });
        continue;
      }
      const lines = txt.replace(/\r\n/g, '\n').split('\n');
      const matchedExc = thrown.find((exc) => new RegExp(`\\b${exc}\\b`).test(txt));
      if (matchedExc) {
        const idx = lines.findIndex((l) => new RegExp(`@ExceptionHandler\\b[^\\n]*\\b${matchedExc}\\b`).test(l));
        const lineNo = idx >= 0 ? idx + 1 : Math.max(1, lines.findIndex((l) => l.includes(matchedExc)) + 1);
        pushCard({
          kind: 'exception_handler',
          title: `Global handler covers ${matchedExc}`,
          path: mp.path,
          line: lineNo,
          detail: (lines[lineNo - 1] || mp.detail || '').trim().slice(0, 140),
        });
      }
    }
  }

  // 4. Global auth / security filter matches when finding claims missing endpoint auth
  if (/\b(auth|authentication|authorization|unauthenticated|preauthorize|role|permission|security|permitall)\b/i.test(hay)) {
    const guards = (flowData && Array.isArray(flowData.global_guards)) ? flowData.global_guards : [];
    for (const g of guards.slice(0, 3)) {
      if (g && g.kind === 'auth') {
        pushCard({
          kind: 'global_guard',
          title: `Global auth rule [${g.framework}] ${g.route_prefix || '/**'}${g.permit_all ? ' (permitAll)' : ''}`,
          path: g.path,
          line: g.line || 1,
          detail: g.detail || '',
        });
      }
    }
  }

  if (!cards.length) return { cards: [], text: '' };
  const header = 'POSITIVE_ORACLE_CARDS (exact file:line facts found in checkout; verify via arw_read_lines before citing. Never withdraw a finding merely because static callers=0 — withdrawal requires positive counter-evidence):';
  const lines = [header, ...cards.map((c) => `- [${c.kind}] ${c.title} @ ${c.path}:${c.line} — ${c.detail}`)];
  let text = lines.join('\n');
  if (text.length > maxChars) text = `${text.slice(0, Math.max(0, maxChars - 18))}\n... (truncated)`;
  return { cards, text };
}

module.exports = { enabled, buildPositiveOracleCards };
