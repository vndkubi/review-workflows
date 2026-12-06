'use strict';
// Bounded execution-flow spine builder (0 tokens, deterministic).
// Traces reverse call edges from changed declarations (<=3 hops) back to
// entrypoints (HTTP routes, MQ/event listeners, scheduled jobs), collects
// auth/transaction tags, downstream sinks, and sibling entrypoints.
// Stays a pure leaf module: no require of plan, driver, prompts, or pr-review.
const fs = require('node:fs');
const path = require('node:path');
const { envInt } = require('./util');
const adapters = require('./adapters');
const git = require('./git');

const TEST_RE = /(?:^|\/)(?:test|tests|__tests__|spec|specs|fixtures|testdata|testsuite)\/|(?:Tests?|IT)\.(?:java|kt|swift)$|(^|\/)test_[^/]*\.py$|_test\.(?:py|go|rs)$|\.(?:test|spec)\.[jt]sx?$/i;
const RELIABLE_CONFIDENCE = new Set(['ast', 'ast-dispatch', 'typed', 'interface', 'resolved']);
const AUTH_RE = /@(?:PreAuthorize|Secured|RolesAllowed|PermitAll)\b|@login_required\b|@permission_required\b|\bDepends\s*\(/;
const TX_RE = /@Transactional\b|@transaction\.atomic\b|\bsession\.begin\b/;
const EVENT_ENTRY_RE = /@(KafkaListener|RabbitListener|JmsListener|SqsListener|EventListener|StreamListener|app\.task|shared_task)\b/;
const SCHEDULED_ENTRY_RE = /@(Scheduled|Cron)\b/;

const HTTP_VERB_RULES = [
  ['GET', /@(?:GetMapping|Get)\b|\.(?:get|route)\s*\(/],
  ['POST', /@(?:PostMapping|Post)\b|\.post\s*\(/],
  ['PUT', /@(?:PutMapping|Put)\b|\.put\s*\(/],
  ['DELETE', /@(?:DeleteMapping|Delete)\b|\.delete\s*\(/],
  ['PATCH', /@(?:PatchMapping|Patch)\b|\.patch\s*\(/],
];

const SINK_PATTERNS = [
  { kind: 'DB-write', re: /\b(?:[A-Za-z_]\w*\.(?:save|saveAll|saveAndFlush|saveOrUpdate|delete|deleteBy\w*|update|insert|persist|merge|flush|commit|executeUpdate))\s*\(/g },
  { kind: 'DB-write', re: /\b(?:INSERT\s+INTO|UPDATE\s+[A-Za-z_]\w*\s+SET|DELETE\s+FROM)\b/gi },
  { kind: 'Event/Outbox', re: /\b(?:kafkaTemplate\.send|rabbitTemplate\.convertAndSend|[A-Za-z_]\w*\.(?:publishEvent|publish|emit|delay|apply_async)|[Oo]utbox[A-Za-z0-9_]*\.\w+)\s*\(/g },
  { kind: 'External-HTTP', re: /\b(?:restTemplate|webClient|httpClient|requests|httpx)\s*\.\s*\w+|\b(?:fetch|axios)\s*\(/g },
];

function isTestPath(p) {
  return TEST_RE.test(String(p || ''));
}

function shortMethod(sym) {
  const s = String(sym || '');
  const dot = s.lastIndexOf('.');
  return dot >= 0 ? s.slice(dot + 1) : s;
}

function linesOf(rawText) {
  return String(rawText || '').replace(/\r\n/g, '\n').split('\n');
}

function extractVerb(above) {
  for (const [verb, re] of HTTP_VERB_RULES) {
    if (re.test(above)) return verb;
  }
  const m = /@RequestMapping\s*\([^)]*RequestMethod\.(GET|POST|PUT|DELETE|PATCH)/.exec(above);
  if (m) return m[1];
  return null;
}

function extractTags(lines, start, end) {
  const sIdx = Math.max(0, (start || 1) - 1);
  const above = lines.slice(Math.max(0, sIdx - 6), Math.min(lines.length, sIdx + 1)).join('\n');
  let classAbove = '';
  for (let i = sIdx; i >= 0; i -= 1) {
    if (/\bclass\s+[A-Za-z_]\w*/.test(lines[i])) {
      classAbove = lines.slice(Math.max(0, i - 6), i + 1).join('\n');
      break;
    }
  }
  const window = `${classAbove}\n${above}`;
  const bodySlice = lines.slice(sIdx, Math.min(lines.length, Math.max(sIdx + 1, end || sIdx + 1))).join('\n');
  const tags = [];
  if (AUTH_RE.test(window)) tags.push('auth');
  if (TX_RE.test(window) || /\btransaction\.atomic\b|\bsession\.begin\b/.test(bodySlice)) tags.push('tx');
  return tags;
}

function detectEntrypoint(rel, rawText, start, end) {
  if (!rawText) return null;
  const routes = adapters.endpointsFor(rel, rawText, { path: rel, start, end });
  const lines = linesOf(rawText);
  const sIdx = Math.max(0, (start || 1) - 1);
  const above = lines.slice(Math.max(0, sIdx - 6), Math.min(lines.length, sIdx + 2)).join('\n');
  if (routes && routes.length) {
    const verb = extractVerb(above);
    return {
      kind: 'HTTP',
      label: verb ? `HTTP ${verb} ${routes[0]}` : `HTTP ${routes[0]}`,
      routes: [...routes],
    };
  }
  const ev = EVENT_ENTRY_RE.exec(above);
  if (ev) {
    return { kind: 'EVENT', label: `EVENT @${ev[1]}`, routes: [] };
  }
  const sc = SCHEDULED_ENTRY_RE.exec(above);
  if (sc) {
    return { kind: 'SCHEDULED', label: `SCHEDULED @${sc[1]}`, routes: [] };
  }
  return null;
}

function buildDeclLookup(indexes) {
  const byPath = new Map();
  for (const idx of indexes || []) {
    if (!idx || !idx.path) continue;
    const decls = [];
    for (const m of idx.methods || []) {
      const sym = m.owner ? `${m.owner}.${m.name}` : m.name;
      decls.push({ symbol: sym, name: m.name, owner: m.owner || null, start: m.start, end: m.end || m.start });
    }
    byPath.set(idx.path, decls);
  }
  return byPath;
}

function resolveRange(byPath, rel, symbol, hintLine) {
  const decls = byPath.get(rel) || [];
  const exact = decls.find((d) => d.symbol === symbol);
  if (exact) return [exact.start, exact.end];
  if (Number.isInteger(hintLine) && hintLine > 0) {
    const enclosing = decls.find((d) => d.start <= hintLine && hintLine <= d.end);
    if (enclosing) return [enclosing.start, enclosing.end];
    return [hintLine, hintLine + 25];
  }
  const byName = decls.find((d) => d.name === shortMethod(symbol));
  if (byName) return [byName.start, byName.end];
  return [1, 1];
}

function collectSiblingEntrypoints(rel, rawText, decls, excludeSymbol, reverseEdgesByTarget, chainFileOwners) {
  const siblings = [];
  const seen = new Set([excludeSymbol]);
  const pushSib = (sym, line, entry) => {
    if (!sym || seen.has(sym) || siblings.length >= 5) return;
    seen.add(sym);
    siblings.push({ path: rel, symbol: sym, line, label: entry.label });
  };

  if (rawText && decls && decls.length) {
    for (const d of decls) {
      if (seen.has(d.symbol)) continue;
      const entry = detectEntrypoint(rel, rawText, d.start, d.end);
      if (entry) pushSib(d.symbol, d.start, entry);
    }
  } else if (rawText) {
    // Fallback regex scan for mapping annotations when index declarations are missing.
    const lines = linesOf(rawText);
    for (let i = 0; i < lines.length && siblings.length < 5; i += 1) {
      if (!/@(?:Get|Post|Put|Delete|Patch|Request|KafkaListener|RabbitListener|Scheduled)Mapping|@(?:KafkaListener|RabbitListener|Scheduled)\b/.test(lines[i])) continue;
      const lineNo = i + 1;
      const sig = lines.slice(i + 1, Math.min(lines.length, i + 5)).join(' ');
      const mm = /\b([a-z][A-Za-z0-9_]*)\s*\(/.exec(sig);
      const sym = mm ? mm[1] : `line_${lineNo}`;
      const entry = detectEntrypoint(rel, rawText, lineNo + 1, lineNo + 5);
      if (entry) pushSib(sym, lineNo, entry);
    }
  }

  // Also check other entrypoints already in reverseEdges touching the same changed files/owners.
  for (const list of reverseEdgesByTarget.values()) {
    for (const edge of list) {
      if (siblings.length >= 5) break;
      const toFile = edge.to && edge.to.path;
      if (!toFile || !chainFileOwners.has(toFile)) continue;
      if (seen.has(edge.from.symbol)) continue;
      if (edge.from.path === rel) continue;
      // Only include callers that themselves look like entrypoints (handled outside when blobs are loaded).
      seen.add(edge.from.symbol);
    }
  }
  return siblings;
}

function collectSinks({ chainNodes, callees, readFileText, parsed }) {
  const sinks = [];
  const seen = new Set();
  const pushSink = (sink) => {
    const key = `${sink.kind}\0${sink.symbol}\0${sink.path || ''}\0${sink.line || 0}`;
    if (seen.has(key) || sinks.length >= 6) return;
    seen.add(key);
    sinks.push(sink);
  };

  const chainFiles = new Set(chainNodes.map((n) => n.path));
  const cards = (callees && callees.cards) || [];
  for (const card of cards) {
    if (!card || !card.location) continue;
    const locMatch = /^(?:\[[^\]]+\]\s+)?([^:\s]+):(\d+)/.exec(card.location);
    const cardPath = locMatch ? locMatch[1] : null;
    const cardLine = locMatch ? Number(locMatch[2]) : null;
    const cardText = `${card.symbol || ''}\n${(card.lines || []).join('\n')}`;
    let kind = null;
    if (/Repository|Mapper|Dao|Jdbc|EntityManager|\.(?:save|delete|update|insert|persist)\b|INSERT\s+INTO|UPDATE\s+|DELETE\s+FROM/i.test(cardText)) {
      kind = 'DB-write';
    } else if (/Outbox|Kafka|Rabbit|Publisher|Event|Broker/i.test(cardText)) {
      kind = 'Event/Outbox';
    } else if (/RestTemplate|WebClient|HttpClient|Feign/i.test(cardText)) {
      kind = 'External-HTTP';
    }
    if (!kind) continue;
    // Link cards invoked from chain files or defined inside chain files.
    const linked = (cardPath && chainFiles.has(cardPath)) || (callees && (callees.traitsByCall || []).some((t) => chainFiles.has(t.file) && t.location === card.location));
    if (linked) pushSink({ kind, symbol: card.symbol || cardPath, path: cardPath, line: cardLine });
  }

  // Scan chain node method bodies (or changed files' added lines if node is narrow) for concrete sink calls.
  const addedByFile = new Map();
  for (const f of parsed || []) {
    if (!f || !chainFiles.has(f.path)) continue;
    const arr = [];
    for (const h of f.hunks || []) {
      for (const l of h.lines || []) if (l.type === '+') arr.push({ line: l.new_line, text: l.text });
    }
    addedByFile.set(f.path, arr);
  }

  for (const node of chainNodes) {
    const raw = readFileText(node.path);
    if (!raw) continue;
    const all = linesOf(raw);
    const startIdx = Math.max(0, (node.start || 1) - 1);
    const endIdx = Math.min(all.length, Math.max(startIdx + 1, node.end || startIdx + 30));
    for (let i = startIdx; i < endIdx && sinks.length < 6; i += 1) {
      const lineText = all[i];
      if (/^\s*(?:\/\/|\/\*|\*|#)/.test(lineText)) continue;
      for (const { kind, re } of SINK_PATTERNS) {
        re.lastIndex = 0;
        const m = re.exec(lineText);
        if (m) {
          pushSink({ kind, symbol: m[0].replace(/\($/, '').trim(), path: node.path, line: i + 1 });
        }
      }
    }
    if (node.changed) {
      for (const l of addedByFile.get(node.path) || []) {
        if (l.line >= node.start && l.line <= node.end) continue;
        if (/^\s*(?:\/\/|\/\*|\*|#)/.test(l.text)) continue;
        for (const { kind, re } of SINK_PATTERNS) {
          re.lastIndex = 0;
          const m = re.exec(l.text);
          if (m) pushSink({ kind, symbol: m[0].replace(/\($/, '').trim(), path: node.path, line: l.line });
        }
      }
    }
  }
  return sinks;
}

function buildFlowSpines({ cwd, head = 'HEAD', impact, callees = null, indexes = [], parsed = [], maxEntrypoints } = {}) {
  const cap = Number.isInteger(maxEntrypoints) ? maxEntrypoints : envInt('ARW_FLOW_MAX_ENTRYPOINTS', 5);
  if (cap <= 0 || !impact || impact.error || !Array.isArray(impact.changed) || !impact.changed.length) {
    return { flows: [], entrypoints: 0, fanout_capped: false, max_entrypoints: cap };
  }

  const changedFiles = new Set((parsed || []).filter((f) => f && f.path).map((f) => f.path));
  const changedNodes = impact.changed.filter((c) => c && c.path && !isTestPath(c.path));
  if (!changedNodes.length) {
    return { flows: [], entrypoints: 0, fanout_capped: false, max_entrypoints: cap };
  }

  const byPath = buildDeclLookup(indexes);

  // Reverse adjacency from impact.edges: keep only reliable, local, non-test edges.
  const revByTarget = new Map();
  const revByShort = new Map();
  const pushRev = (map, key, edge) => {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(edge);
  };
  for (const e of impact.edges || []) {
    if (!e || e.repo || !e.from || !e.to || !e.from.path || !e.to.path) continue;
    if (!RELIABLE_CONFIDENCE.has(e.confidence)) continue;
    if (isTestPath(e.from.path) || isTestPath(e.to.path)) continue;
    pushRev(revByTarget, `${e.to.path}\0${e.to.symbol}`, e);
    pushRev(revByShort, `${e.to.path}\0${shortMethod(e.to.symbol)}`, e);
  }

  // Batch-read all candidate files referenced by changed declarations or reliable reverse edges.
  const candidatePaths = new Set();
  for (const c of changedNodes) candidatePaths.add(c.path);
  for (const list of revByTarget.values()) {
    for (const e of list) {
      candidatePaths.add(e.from.path);
      candidatePaths.add(e.to.path);
    }
  }
  const fileCache = new Map();
  if (cwd && candidatePaths.size) {
    try {
      const blobs = git.readBlobs(cwd, head, [...candidatePaths]);
      for (const [k, v] of blobs.entries()) fileCache.set(k, v);
    } catch {
      /* fallback below */
    }
  }
  const readFileText = (rel) => {
    if (!rel) return null;
    if (fileCache.has(rel)) return fileCache.get(rel);
    if (cwd) {
      const abs = path.join(cwd, rel);
      if (fs.existsSync(abs)) {
        try {
          const txt = fs.readFileSync(abs, 'utf8');
          fileCache.set(rel, txt);
          return txt;
        } catch {
          /* ignore */
        }
      }
    }
    fileCache.set(rel, null);
    return null;
  };

  // Reverse BFS (<=3 hops) from each changed declaration back to entrypoints.
  const chainsByEntry = new Map(); // entryKey -> { entry, chains: [chainNodes] }
  for (const ch of changedNodes) {
    const start = (ch.lines && ch.lines[0]) || 1;
    const end = (ch.lines && ch.lines[1]) || start;
    const startNode = { path: ch.path, symbol: ch.symbol, line: start, start, end, changed: true };
    const queue = [{ node: startNode, pathNodes: [startNode], visited: new Set([`${ch.path}\0${ch.symbol}`]), depth: 0 }];

    while (queue.length) {
      const cur = queue.shift();
      const raw = readFileText(cur.node.path);
      const entry = detectEntrypoint(cur.node.path, raw, cur.node.start, cur.node.end);
      if (entry) {
        const entryKey = `${cur.node.path}\0${cur.node.symbol}`;
        if (!chainsByEntry.has(entryKey)) {
          chainsByEntry.set(entryKey, { entrypoint: { ...entry, path: cur.node.path, symbol: cur.node.symbol, line: cur.node.start, start: cur.node.start, end: cur.node.end }, chains: [] });
        }
        chainsByEntry.get(entryKey).chains.push([...cur.pathNodes].reverse());
        // Stop expanding past an entrypoint; continue BFS for other branches only if depth === 0?
        // If depth === 0 itself is an entrypoint, also check if another controller wraps it (unlikely) — stopping at entrypoint is clean.
        continue;
      }
      if (cur.depth >= 3) continue;

      const exactEdges = revByTarget.get(`${cur.node.path}\0${cur.node.symbol}`) || [];
      const fallbackEdges = exactEdges.length ? exactEdges : (revByShort.get(`${cur.node.path}\0${shortMethod(cur.node.symbol)}`) || []);
      for (const e of fallbackEdges) {
        const callerSym = e.from.symbol || '(top level)';
        const callerKey = `${e.from.path}\0${callerSym}`;
        if (cur.visited.has(callerKey)) continue;
        const [rs, re] = resolveRange(byPath, e.from.path, callerSym, e.from.line);
        const isChanged = changedNodes.some((x) => x.path === e.from.path && x.symbol === callerSym);
        const nextNode = { path: e.from.path, symbol: callerSym, line: e.from.line || rs, start: rs, end: re, changed: isChanged, via: e.confidence };
        const nextVisited = new Set(cur.visited);
        nextVisited.add(callerKey);
        queue.push({ node: nextNode, pathNodes: [...cur.pathNodes, nextNode], visited: nextVisited, depth: cur.depth + 1 });
      }
    }
  }

  const totalEntrypoints = chainsByEntry.size;
  if (!totalEntrypoints) {
    return { flows: [], entrypoints: 0, fanout_capped: false, max_entrypoints: cap };
  }
  if (totalEntrypoints > cap) {
    return {
      flows: [],
      entrypoints: totalEntrypoints,
      fanout_capped: true,
      max_entrypoints: cap,
      note: `Flow expansion capped: changed declarations fan out to ${totalEntrypoints} entrypoints (limit ARW_FLOW_MAX_ENTRYPOINTS=${cap}); review callers via impact checks.`,
    };
  }

  const flows = [];
  let idx = 0;
  for (const group of chainsByEntry.values()) {
    idx += 1;
    // Prefer the longest chain (or merge unique nodes cleanly in execution order)
    const primaryChain = [...group.chains].sort((a, b) => b.length - a.length)[0];
    const seenNode = new Set();
    const mergedChain = [];
    for (const ch of [primaryChain, ...group.chains]) {
      for (const n of ch) {
        const k = `${n.path}\0${n.symbol}`;
        if (seenNode.has(k)) continue;
        seenNode.add(k);
        const raw = readFileText(n.path);
        const tags = raw ? extractTags(linesOf(raw), n.start, n.end) : [];
        mergedChain.push({ path: n.path, symbol: n.symbol, line: n.line, start: n.start, end: n.end, changed: Boolean(n.changed), tags });
      }
    }

    const entry = group.entrypoint;
    const entryRaw = readFileText(entry.path);
    const entryTags = entryRaw ? extractTags(linesOf(entryRaw), entry.start, entry.end) : [];
    const sinks = collectSinks({ chainNodes: mergedChain, callees, readFileText, parsed });
    const chainFileSet = new Set(mergedChain.map((n) => n.path));
    const siblings = collectSiblingEntrypoints(entry.path, entryRaw, byPath.get(entry.path) || [], entry.symbol, revByTarget, chainFileSet);

    const changedInFlow = [...new Set(mergedChain.filter((n) => changedFiles.has(n.path) || n.changed).map((n) => n.path))];
    const candidateFiles = [entry.path, ...mergedChain.map((n) => n.path), ...sinks.map((s) => s.path).filter(Boolean)];
    const existingFiles = [...new Set(candidateFiles)].filter((rel) => readFileText(rel) !== null);
    const crossesOutsideDiff = Boolean(!changedFiles.has(entry.path) || sinks.some((s) => s.path && !changedFiles.has(s.path)));

    flows.push({
      id: `FLOW-${idx}`,
      entrypoint: { kind: entry.kind, label: entry.label, routes: entry.routes, path: entry.path, symbol: entry.symbol, line: entry.line, tags: entryTags },
      chain: mergedChain,
      sinks,
      siblings,
      changed_files: changedInFlow,
      files: existingFiles,
      crosses_outside_diff: crossesOutsideDiff,
    });
  }

  return { flows, entrypoints: totalEntrypoints, fanout_capped: false, max_entrypoints: cap };
}

function renderFlowSpines(flowData, maxChars = 2500) {
  if (!flowData) return '';
  if (flowData.fanout_capped) {
    return `\n## Execution flow spines (entry -> changed -> sink)\n${flowData.note}\n`;
  }
  if (!Array.isArray(flowData.flows) || !flowData.flows.length) return '';

  const out = ['', '## Execution flow spines (entry -> changed -> sink)'];
  for (const flow of flowData.flows) {
    const ep = flow.entrypoint;
    const epTags = ep.tags && ep.tags.length ? ` [${ep.tags.join(',')}]` : '';
    const steps = flow.chain.map((n) => {
      const tags = n.tags && n.tags.length ? ` [${n.tags.join(',')}]` : '';
      const chTag = n.changed ? ' [CHANGED]' : '';
      return `${n.symbol} (${n.path}:${n.line})${tags}${chTag}`;
    });
    out.push(`${flow.id} [${ep.label}]${epTags}${flow.crosses_outside_diff ? ' [crosses diff boundary]' : ''}: ${steps.join(' -> ')}`);
    if (flow.sinks && flow.sinks.length) {
      out.push(`  Sinks: ${flow.sinks.map((s) => `${s.kind}: ${s.symbol}${s.path ? ` (${s.path}${s.line ? `:${s.line}` : ''})` : ''}`).join('; ')}`);
    }
    if (flow.siblings && flow.siblings.length) {
      out.push(`  Sibling entrypoints: ${flow.siblings.map((s) => `${s.label} (${s.symbol} @ ${s.path}:${s.line})`).join('; ')}`);
    }
  }
  const text = `${out.join('\n')}\n`;
  if (text.length <= maxChars) return text;
  const note = '\n... (flow spines truncated to 2500 chars)';
  const cut = text.slice(0, Math.max(0, maxChars - note.length));
  const nl = cut.lastIndexOf('\n');
  return `${nl > 0 ? cut.slice(0, nl) : cut}${note}\n`;
}

module.exports = { buildFlowSpines, renderFlowSpines, isTestPath };
