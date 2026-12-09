'use strict';
// Zero-token runtime grounder for A1: recovers verbatim source lines and line
// ranges for slightly truncated or UTF-8-mojibake code quotes using unique
// distinctive anchor tokens within a narrow +/-15-line window, and auto-anchors
// reviewed file coverage rows to diff hunk anchors. Never invents code; ambiguous
// or unmatched quotes stay ungrounded so strict validation still rejects them.
const { resolveAnchor } = require('./anchors');

const STOP_WORDS = new Set([
  'public', 'private', 'protected', 'static', 'final', 'void', 'return', 'null', 'true', 'false',
  'const', 'let', 'var', 'function', 'async', 'await', 'import', 'from', 'export', 'default',
  'class', 'interface', 'extends', 'implements', 'this', 'super', 'else', 'throw', 'catch', 'try',
  'string', 'number', 'boolean', 'object', 'none', 'self', 'def', 'pass', 'func', 'package', 'type', 'struct',
]);

const TOKEN_RE = /[A-Za-z_][A-Za-z0-9_]{3,}|"(?:[^"\\]|\\.){2,30}"|'(?:[^'\\]|\\.){2,30}'/g;

function grounderEnabled(env = process.env) {
  return String((env && env.ARW_RUNTIME_GROUNDER) || 'on').trim().toLowerCase() !== 'off';
}

function extractAnchorTokens(quote) {
  const toks = [];
  const seen = new Set();
  for (const m of String(quote || '').matchAll(TOKEN_RE)) {
    const t = m[0];
    if (STOP_WORDS.has(t.toLowerCase()) || seen.has(t)) continue;
    seen.add(t);
    toks.push(t);
  }
  toks.sort((a, b) => b.length - a.length);
  return toks.slice(0, 4);
}

function groundCodeEvidence(ev, lines, { window = 15 } = {}) {
  if (
    !ev ||
    ev.kind !== 'code' ||
    ev.repo ||
    typeof ev.quote !== 'string' ||
    !Array.isArray(lines) ||
    !lines.length ||
    !Number.isInteger(ev.start_line) ||
    ev.start_line < 1
  ) {
    return { ok: false, reason: 'invalid_input' };
  }
  const tokens = extractAnchorTokens(ev.quote);
  if (tokens.length < 2) return { ok: false, reason: 'too_few_tokens', tokens };

  const qLines = ev.quote.replace(/\r\n/g, '\n').split('\n').filter((l) => l.trim()).length || 1;
  const spanLen = Math.min(5, Math.max(1, qLines));
  const endRef = Number.isInteger(ev.end_line) && ev.end_line >= ev.start_line ? ev.end_line : ev.start_line;
  const lo = Math.max(1, ev.start_line - window);
  const hi = Math.min(lines.length, endRef + window);
  const minNeeded = tokens.length <= 2 ? tokens.length : Math.ceil(tokens.length * 0.75);

  const candidates = [];
  for (let s = lo; s <= hi; s += 1) {
    const maxE = Math.min(hi, s + spanLen + 1);
    for (let e = s; e <= maxE; e += 1) {
      const text = lines.slice(s - 1, e).join('\n');
      let hit = 0;
      for (const tok of tokens) {
        if (text.includes(tok)) hit += 1;
      }
      if (hit >= minNeeded) {
        candidates.push({ s, e, hit, dist: Math.abs(s - ev.start_line), lenPenalty: e - s, text });
      }
    }
  }
  if (!candidates.length) return { ok: false, reason: 'not_found', tokens };

  candidates.sort((a, b) => b.hit - a.hit || a.dist - b.dist || a.lenPenalty - b.lenPenalty);
  const best = candidates[0];
  const competing = candidates.filter(
    (c) => c.hit === best.hit && (c.e < best.s || c.s > best.e) && Math.abs(c.dist - best.dist) <= 3,
  );
  if (competing.length) return { ok: false, reason: 'ambiguous', tokens };

  return { ok: true, start_line: best.s, end_line: best.e, quote: best.text, tokens };
}

function autoAnchorCoverageRow(row, anchors, sources) {
  if (!row || typeof row.id !== 'string' || !row.id.startsWith('file:') || row.disposition !== 'reviewed') {
    return { ok: false };
  }
  if (!Array.isArray(anchors) || !anchors.length || !sources || typeof sources.code !== 'function') {
    return { ok: false };
  }
  const file = row.id.slice(5);
  const hunk = anchors.find((a) => a && a.path === file);
  if (!hunk) return { ok: false };
  const resolved = resolveAnchor(hunk.id, anchors, (f, rev) => sources.code(f, rev));
  if (!resolved || !resolved.evidence) return { ok: false };
  return { ok: true, anchorId: hunk.id, evidence: resolved.evidence };
}

module.exports = {
  grounderEnabled,
  extractAnchorTokens,
  groundCodeEvidence,
  autoAnchorCoverageRow,
};
