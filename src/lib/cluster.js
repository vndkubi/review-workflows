'use strict';
// Duplicate clustering. A voter is one independent packet (unit/role); the
// same defect reported by several voters is corroboration (votes), and costs
// only one red-team rebuttal.
const { collapse } = require('./validate');
const { jaccard, concepts, codeTokens } = require('./semantic');

const STOPWORDS = new Set(
  'a an the of to in on for and or is are be by with when not no it its this that from at as can may does do should missing wrong incorrect'.split(' '),
);
const SEVERITY_RANK = { P1: 1, P2: 2, P3: 3, P4: 4 };
const SPAN_SLACK = 3;

function words(title) {
  return new Set(
    String(title)
      .toLowerCase()
      .split(/[^\p{L}\p{N}_]+/u)
      .filter((w) => w.length > 1 && !STOPWORDS.has(w)),
  );
}

function primaryCodeEvidence(f) {
  return Array.isArray(f && f.evidence) ? f.evidence.find((e) => e && e.kind === 'code') || null : null;
}

function spansOverlapPair(x, y) {
  return Boolean(
    x &&
    y &&
    x.kind === 'code' &&
    y.kind === 'code' &&
    x.path === y.path &&
    (x.revision || 'reviewed') === (y.revision || 'reviewed') &&
    x.start_line <= y.end_line + SPAN_SLACK &&
    y.start_line <= x.end_line + SPAN_SLACK,
  );
}

function primarySpansOverlap(a, b) {
  return spansOverlapPair(primaryCodeEvidence(a), primaryCodeEvidence(b));
}

function spansOverlap(a, b) {
  return (a.evidence || []).some((x) => (b.evidence || []).some((y) => spansOverlapPair(x, y)));
}

function sameAsis(a, b) {
  const x = collapse(a.fix.asis);
  return a.fix.kind === 'code_change' && b.fix.kind === 'code_change' && x.length >= 10 && x === collapse(b.fix.asis);
}

const SAME_TITLE = 0.6;

function fixTokens(f) {
  return f && f.fix && f.fix.kind === 'code_change' && f.fix.asis ? codeTokens(f.fix.asis) : new Set();
}

function titleSimilarity(a, b) {
  const wordSim = jaccard(words(a.title), words(b.title));
  const semSim = jaccard(concepts(`${a.title} ${a.asis || ''}`), concepts(`${b.title} ${b.asis || ''}`));
  return Math.max(wordSim, semSim);
}

function canonicalConcepts(f) {
  const out = new Set();
  for (const x of concepts(`${f.title} ${f.asis || ''}`)) if (x.startsWith('#')) out.add(x);
  return out;
}

function sharedCanonicalConcepts(a, b) {
  const ca = canonicalConcepts(a);
  const cb = canonicalConcepts(b);
  let n = 0;
  for (const x of ca) if (cb.has(x)) n += 1;
  return n;
}

function pathBasenameTokens(f) {
  const out = new Set();
  for (const ev of (f && f.evidence) || []) {
    if (!ev || ev.kind !== 'code' || typeof ev.path !== 'string') continue;
    const base = ev.path.split('/').pop().replace(/\.[^.]+$/, '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
    for (const tok of base.split(/[^a-z0-9]+/)) if (tok.length > 1) out.add(tok);
  }
  return out;
}

function sharedDomainWords(a, b) {
  const wa = words(a.title);
  const wb = words(b.title);
  const pa = pathBasenameTokens(a);
  const pb = pathBasenameTokens(b);
  let n = 0;
  for (const w of wa) {
    if (!wb.has(w)) continue;
    if (pa.has(w) && pb.has(w)) continue;
    n += 1;
  }
  return n;
}

// Distinct root-cause classes that frequently touch the same line or method
// (e.g., ReDoS vs formatting on the same regex constant, NPE vs auth logic,
// or auth bypass vs caller-supplied pricing) must not collapse on weak
// line/fix overlap or chain across intermediate findings.
const NON_NULL_CLASSES = ['#auth', '#boundary', '#injection', '#concurrency', '#secret', '#performance'];
const ROOT_CLASSES = ['#auth', '#money', '#concurrency', '#injection', '#secret', '#missing', '#performance'];
function disjointDefectClass(a, b) {
  const ca = canonicalConcepts(a);
  const cb = canonicalConcepts(b);
  if (ca.has('#performance') !== cb.has('#performance')) return true;
  if (ca.has('#missing') && !cb.has('#missing') && NON_NULL_CLASSES.some((c) => cb.has(c))) return true;
  if (cb.has('#missing') && !ca.has('#missing') && NON_NULL_CLASSES.some((c) => ca.has(c))) return true;
  const ra = [...ca].filter((c) => ROOT_CLASSES.includes(c));
  const rb = [...cb].filter((c) => ROOT_CLASSES.includes(c));
  if (ra.length > 0 && rb.length > 0 && !ra.some((c) => rb.includes(c))) return true;
  // Separate orthogonal sub-concerns that share #money: currency representation,
  // pricing/total calculation, and entity state/lifecycle transitions.
  const ta = `${a.title || ''} ${a.asis || ''}`;
  const tb = `${b.title || ''} ${b.asis || ''}`;
  const CURR_RE = /\bcurrenc(?:y|ies)\b/i;
  if ((CURR_RE.test(a.title || '') && !CURR_RE.test(tb)) || (CURR_RE.test(b.title || '') && !CURR_RE.test(ta))) return true;
  const STATE_TITLE_RE = /\b(?:status|lifecycle|state|workflow|transition|paid|reopen)\b/i;
  const STATE_ANY_RE = /\b(?:status|lifecycle|state|workflow|transition|paid|reopen|cancelled|canceled)\b/i;
  if (!ca.has('#concurrency') && !cb.has('#concurrency')) {
    if ((STATE_TITLE_RE.test(a.title || '') && !STATE_ANY_RE.test(tb)) || (STATE_TITLE_RE.test(b.title || '') && !STATE_ANY_RE.test(ta))) return true;
  }
  return false;
}

// 0 when not duplicates, otherwise how strongly they look alike.
function duplicateStrength(a, b) {
  const sim = titleSimilarity(a, b);
  if (sim < SAME_TITLE && disjointDefectClass(a, b)) return 0;
  const primaryOverlap = primarySpansOverlap(a, b);
  const anyOverlap = primaryOverlap || spansOverlap(a, b);
  const overlap = primaryOverlap || (anyOverlap && sim >= 0.35);
  const asis = sameAsis(a, b);
  const ta = fixTokens(a);
  const tb = fixTokens(b);
  const fixSim = jaccard(ta, tb);
  const sameFix = asis || (ta.size >= 2 && tb.size >= 2 && fixSim >= 0.6);
  const conceptOverlap =
    overlap &&
    sharedCanonicalConcepts(a, b) >= 1 &&
    (sim >= 0.15 || (sharedDomainWords(a, b) >= 1 && sim >= 0.10));
  if (!(sim >= SAME_TITLE || (overlap && sim >= 0.2) || conceptOverlap || (sameFix && sim >= 0.2))) return 0;
  return sim + (overlap ? 0.3 : 0) + (sameFix ? 0.3 : 0);
}

function isDuplicate(a, b) {
  return duplicateStrength(a, b) > 0;
}

// entries: [{ finding, voter }] -> [{ id, canonical_id, members, voters, votes, severity }]
// Members are sorted most severe first; the canonical member leads.
//
// Pairs merge strongest first. A voter that reported two findings with
// different titles saw two defects, so no merge may put both in one cluster
// (otherwise a chain of look-alike pairs - easy in a small file where every
// span overlaps - folds distinct defects together and hides one of them).
function findingClusters(entries) {
  const pairs = [];
  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      if (entries[i].voter === entries[j].voter) continue;
      const s = duplicateStrength(entries[i].finding, entries[j].finding);
      if (s > 0) pairs.push([s, i, j]);
    }
  }
  pairs.sort((x, y) => y[0] - x[0] || x[1] - y[1] || x[2] - y[2]);
  const distinct = (i, j) => entries[i].voter === entries[j].voter && titleSimilarity(entries[i].finding, entries[j].finding) < SAME_TITLE;
  const incompatibleClass = (i, j) =>
    titleSimilarity(entries[i].finding, entries[j].finding) < SAME_TITLE &&
    disjointDefectClass(entries[i].finding, entries[j].finding);
  const clusterOf = entries.map((_, i) => i);
  const members = new Map(entries.map((_, i) => [i, [i]]));
  for (const [, i, j] of pairs) {
    const a = clusterOf[i];
    const b = clusterOf[j];
    if (a === b) continue;
    if (members.get(a).some((x) => members.get(b).some((y) => distinct(x, y) || incompatibleClass(x, y)))) continue;
    for (const x of members.get(b)) clusterOf[x] = a;
    members.get(a).push(...members.get(b));
    members.delete(b);
  }
  const groups = new Map([...members.entries()].map(([k, list]) => [k, list.map((i) => entries[i])]));
  const clusters = [...groups.values()].map((members) => {
    members.sort((x, y) => SEVERITY_RANK[x.finding.severity] - SEVERITY_RANK[y.finding.severity] || x.finding.id.localeCompare(y.finding.id));
    const voters = [...new Set(members.map((m) => m.voter))].sort();
    return {
      canonical_id: members[0].finding.id,
      members: members.map((m) => m.finding.id),
      voters,
      votes: voters.length,
      severity: members[0].finding.severity,
    };
  });
  clusters.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || a.canonical_id.localeCompare(b.canonical_id));
  clusters.forEach((c, i) => {
    c.id = `C${i + 1}`;
  });
  return clusters;
}

module.exports = { findingClusters, jaccard, words, isDuplicate, SEVERITY_RANK };
