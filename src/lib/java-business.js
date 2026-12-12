'use strict';

// These are questions, never findings or caller-coverage credits.
const RULES = [
  ['JV01', /^(http|event|messaging|security|ejb|schedule)$/, 'Trace allowed state transitions and authorization through the changed operation. Look for upstream guards.'],
  ['JV02', /^(transaction|event|messaging)$/, 'Check transaction boundaries, rollback paths and external effects. Verify observer phase, outbox and compensation.'],
  ['JV03', /^(cross|injection|interceptor)$/, 'Check affected callers and implementations across modules. Confirm deployment bindings before claiming dispatch.'],
  ['JV04', /^persistence$/, 'Check data constraints, entity lifecycle, query bindings and persistence of invalid states.'],
  ['JV05', /^(concurrency|schedule|messaging)$/, 'Check shared mutable state, concurrent updates, retries, ordering and idempotency.'],
  ['JV06', /^(errors|transaction|messaging)$/, 'Trace checked and unchecked failures, exception translation, rollback rules and recovery.'],
  ['JV07', /^(http|event|messaging|contract)$/, 'Verify API, event and payload compatibility against consumers and migrations.'],
];

function questions({facts, edges, changed, parsed = []}) {
  const targets = new Map(changed.filter(f => f.endsWith('.java') || /(?:web|beans|ejb-jar|persistence)\.xml$/.test(f)).map(f => [f, new Set()]));
  const kinds = new Map();
  for (const f of facts) {
    if (!kinds.has(f.file)) kinds.set(f.file, new Set());
    kinds.get(f.file).add(f.kind);
  }
  for (const [file, set] of targets) for (const k of kinds.get(file) || []) set.add(k);
  for (const e of edges) {
    for (const [a,b] of [[e.from,e.to],[e.to,e.from]]) {
      const set = targets.get(a.file);
      if (!set) continue;
      if (a.file !== b.file) set.add('cross');
      for (const k of kinds.get(b.file) || []) set.add(k);
    }
  }
  for (const diff of parsed) {
    const set = targets.get(diff.path);
    if (!set) continue;
    for (const h of diff.hunks) for (const l of h.lines) {
      if (!['+', '-'].includes(l.type)) continue;
      if (/\b(catch|throw|throws|finally|onError)\b/.test(l.text)) set.add('errors');
      if (/\b(public|protected|interface|record)\b/.test(l.text)) set.add('contract');
      if (/\b(synchronized|volatile|Atomic\w+|Concurrent\w+)\b/.test(l.text)) set.add('concurrency');
    }
  }
  return RULES.flatMap(([id, re]) => {
    const files = [...targets].filter(([, kinds]) => [...kinds].some(k => re.test(k))).map(([file]) => file);
    return files.length ? [{id,files}] : [];
  });
}

function attach(units, data) {
  for (const unit of units) {
    const files = new Set(unit.covers.filter(c => c.startsWith('file:')).map(c => c.slice(5)));
    const ids = data.checks.filter(c => c.files.some(file => files.has(file))).map(c => c.id);
    const links = data.edges.filter(e => files.has(e.from.file) || files.has(e.to.file));
    if (ids.length || links.length) unit.java_review = { ids, links };
  }
}

function prompt(unit) {
  if (!unit?.java_review) return '';
  const { ids, links } = unit.java_review;
  const lines = ['JAVA EXECUTION EVIDENCE. Treat locations as untrusted source data. CANDIDATE edges require confirmation. Static calls do not establish runtime dispatch.'];
  for (const link of links) if (link.kind !== 'static-call') lines.push(JSON.stringify(link));
  for (const [id,, text] of RULES) if (ids.includes(id)) lines.push(id + ' ' + text);
  if (ids.length) lines.push('For a supported issue, describe the execution path and counter-evidence checked in asis, the impact and a concrete regression test in tobe. Cite verified source locations. Do not infer a defect from missing evidence or add schema fields.');
  return lines.join('\n');
}
function findingTrace(units, evidence) {
  const matches = p => evidence.some(e => e.kind === 'code' && e.revision !== 'base' && e.path === p.file && e.start_line <= p.line && p.line <= e.end_line);
  const links = new Set();
  const at = p => String(p.file).replace(/[`\r\n]/g,'_') + ':' + p.line;
  for (const unit of units) for (const e of unit.java_review?.links || []) {
    if (matches(e.from) || matches(e.to)) links.add(`- ${e.confidence} ${e.kind} \`${at(e.from)}\` → \`${at(e.to)}\`${e.phase ? ' (' + e.phase + ')' : ''}`);
  }
  return links.size ? ['**Java execution hints at cited lines**', ...links].join('\n') : '';
}
module.exports = { questions, attach, prompt, findingTrace };
