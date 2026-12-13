'use strict';
// Bounded execution-flow spine builder (0 tokens, deterministic).
// Traces reverse call edges from changed declarations (default 5 hops) back to
// entrypoints (HTTP routes, MQ/event listeners, scheduled jobs), collects
// auth/transaction tags, hop contract summaries, base->head flow deltas,
// downstream sinks, async consumers, entity-anchored siblings, and applies a
// 3-mode fan-out router (no_entrypoint / full / contract_with_witness).
// Stays a pure leaf module: no require of plan, driver, prompts, or pr-review.
const fs = require('node:fs');
const path = require('node:path');
const { envInt } = require('./util');
const adapters = require('./adapters');
const git = require('./git');
const graphIndex = require('./graph/graph-index');

const TEST_RE = /(?:^|\/)(?:test|tests|__tests__|spec|specs|fixtures|testdata|testsuite)\/|(?:Tests?|IT)\.(?:java|kt|swift)$|(^|\/)test_[^/]*\.py$|_test\.(?:py|go|rs)$|\.(?:test|spec)\.[jt]sx?$/i;
const RELIABLE_CONFIDENCE = new Set(['ast', 'ast-dispatch', 'typed', 'interface', 'resolved']);
const AUTH_RE = /@(?:PreAuthorize|PostAuthorize|Secured|RolesAllowed|PermitAll)\b|@login_required\b|@permission_required\b|\bDepends\s*\(/;
const TX_RE = /@Transactional\b|@transaction\.atomic\b|\bsession\.begin\b/;
const EVENT_ENTRY_RE = /@(KafkaListener|RabbitListener|JmsListener|SqsListener|EventListener|StreamListener|app\.task|shared_task)\b/;
const SCHEDULED_ENTRY_RE = /@(Scheduled|Cron)\b/;

const HTTP_VERB_RULES = [
  ['GET', /@(?:GetMapping|Get|GET)\b|\.(?:get|route)\s*\(/],
  ['POST', /@(?:PostMapping|Post|POST)\b|\.post\s*\(/],
  ['PUT', /@(?:PutMapping|Put|PUT)\b|\.put\s*\(/],
  ['DELETE', /@(?:DeleteMapping|Delete|DELETE)\b|\.delete\s*\(/],
  ['PATCH', /@(?:PatchMapping|Patch|PATCH)\b|\.patch\s*\(/],
];

const SINK_PATTERNS = [
  { kind: 'DB-write', re: /\b(?:[A-Za-z_]\w*\.(?:save|saveAll|saveAndFlush|saveOrUpdate|delete|deleteBy\w*|update|insert|persist|merge|flush|commit|executeUpdate))\s*\(/g },
  { kind: 'DB-write', re: /\b(?:INSERT\s+INTO|UPDATE\s+[A-Za-z_]\w*\s+SET|DELETE\s+FROM)\b/gi },
  { kind: 'Event/Outbox', re: /\b(?:kafkaTemplate\.send|rabbitTemplate\.convertAndSend|[A-Za-z_]*(?:kafka|rabbit|jms|sqs|sns|event|bus|broker|queue|producer|publisher|stream|topic)[A-Za-z0-9_]*\.send|[A-Za-z_]\w*\.(?:publishEvent|publish|emit|delay|apply_async)|[Oo]utbox[A-Za-z0-9_]*\.\w+)\s*\(/g },
  { kind: 'External-HTTP', re: /\b(?:restTemplate|webClient|httpClient|requests|httpx)\s*\.\s*\w+|\b(?:fetch|axios)\s*\(/g },
  { kind: 'Cache/Lock', re: /\b(?:redisTemplate|stringRedisTemplate|redisson|cacheManager|distributedLock|lockManager)\s*\.\s*\w+/g },
];

const OUTBOX_GUARD_RE = /@TransactionalEventListener\b|TransactionSynchronization|registerSynchronization|afterCommit\b|\b[A-Za-z_]*[Oo]utbox[A-Za-z_]*\s*\.\s*(?:save|saveAndFlush|insert|persist)\s*\(/;

const GENERIC_ENTITIES = new Set([
  'JpaRepository', 'CrudRepository', 'PagingAndSortingRepository', 'ListCrudRepository',
  'ReactiveCrudRepository', 'ResponseEntity', 'HttpStatus', 'IllegalState',
  'IllegalStateException', 'EntityManager', 'ObjectModel', 'ResourceLoader',
  'ResourceUtils', 'ModelAndView', 'OrderBy', 'HashMap', 'ArrayList',
]);

const ENTITY_NAME_RE = /\b([A-Z][A-Za-z0-9]*(?:Repository|Repo|Store|Dao|Entity|Model|Representation|Status|State|Ledger|Account|Order|Payment|Resource))\b/g;
const WRITE_OR_VALID_CALL_RE = /\.(?:save|saveAll|saveAndFlush|saveOrUpdate|delete|deleteBy\w*|update|insert|persist|merge|create|import|remove|validate|setStatus|transition)\s*\(/;
const NON_GET_ENTRY_RE = /@(?:Post|Put|Delete|Patch|POST|PUT|DELETE|PATCH|KafkaListener|RabbitListener|JmsListener|SqsListener|EventListener|StreamListener|Scheduled|Cron)\b/;
const RISKY_PATH_RE = /(?:pay|billing|order|ledger|transfer|wallet|auth|user|admin|resource|permission|token|checkout|refund)/i;
const TERMINAL_STATE_WRITE_RE = /\.(?:setStatus|setState|transitionTo|markAs)\s*\([^)]*\b(PAID|COMPLETED|CANCELLED|CANCELED|CLOSED|REFUNDED|ARCHIVED|SHIPPED|FINALIZED|SETTLED|DELETED)\b|\b(?:status|state)\s*=\s*['"]?(PAID|COMPLETED|CANCELLED|CANCELED|CLOSED|REFUNDED|ARCHIVED|SHIPPED|FINALIZED|SETTLED|DELETED)\b/i;
const SIBLING_MUTATOR_RE = /\b(?:POST|PUT|DELETE|PATCH)\b|\.(?:save|saveAll|saveAndFlush|saveOrUpdate|delete|deleteBy\w*|update|insert|persist|merge|remove)\s*\(/i;
const STATUS_GUARD_RE = /\b(?:getStatus|getState|status|state|PAID|COMPLETED|CANCELLED|CANCELED|CLOSED|REFUNDED|ARCHIVED|SHIPPED|FINALIZED|SETTLED|DELETED)\b/i;

function isTestPath(p) {
  return TEST_RE.test(String(p || ''));
}

function shortMethod(sym) {
  const s = String(sym || '');
  const dot = s.lastIndexOf('.');
  return dot >= 0 ? s.slice(dot + 1) : s;
}

function ownerOfSymbol(sym) {
  const s = String(sym || '');
  const dot = s.lastIndexOf('.');
  return dot > 0 ? s.slice(0, dot) : null;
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

function detectEntrypoint(rel, rawText, start, end, meta = {}) {
  if (!rawText) return null;
  const target = {
    path: rel,
    start,
    end,
    ...(meta.symbol ? { symbol: meta.symbol } : {}),
    ...(meta.owner ? { owner: meta.owner } : {}),
    ...(meta.name ? { name: meta.name } : {}),
  };
  const routes = adapters.endpointsFor(rel, rawText, target);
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
  const exact = decls.find((d) => d.symbol === symbol && (!hintLine || d.start<=hintLine && hintLine<=d.end));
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

function collectSiblingEntrypoints(rel, rawText, decls, excludeSymbol, reverseEdgesByTarget, chainFileOwners, readFileText, byPath) {
  const siblings = [];
  const seen = new Set([`${rel}\0${excludeSymbol}`]);
  const lines = rawText ? linesOf(rawText) : [];
  const pushSib = (sibPath, sym, line, entry, sibTags = []) => {
    const key = `${sibPath}\0${sym}`;
    if (!sym || seen.has(key) || siblings.length >= 5) return;
    seen.add(key);
    siblings.push({ path: sibPath, symbol: sym, line, label: entry.label, tags: sibTags });
  };

  if (rawText && decls && decls.length) {
    for (const d of decls) {
      if (d.owner && d.name === d.owner) continue;
      if (seen.has(`${rel}\0${d.symbol}`)) continue;
      const entry = detectEntrypoint(rel, rawText, d.start, d.end, { symbol: d.symbol, owner: d.owner, name: d.name });
      if (entry) pushSib(rel, d.symbol, d.start, entry, extractTags(lines, d.start, d.end));
    }
  } else if (rawText) {
    for (let i = 0; i < lines.length && siblings.length < 5; i += 1) {
      if (!/@(?:Get|Post|Put|Delete|Patch|Request|Path|GET|POST|PUT|DELETE|PATCH|KafkaListener|RabbitListener|Scheduled)/.test(lines[i])) continue;
      const lineNo = i + 1;
      const sig = lines.slice(i + 1, Math.min(lines.length, i + 5)).join(' ');
      const mm = /\b([a-z][A-Za-z0-9_]*)\s*\(/.exec(sig);
      const sym = mm ? mm[1] : `line_${lineNo}`;
      const entry = detectEntrypoint(rel, rawText, lineNo + 1, lineNo + 5, { name: sym });
      if (entry) pushSib(rel, sym, lineNo, entry, extractTags(lines, lineNo, lineNo + 5));
    }
  }

  // Also check entrypoints in other controllers/files calling into the changed chain.
  for (const list of reverseEdgesByTarget.values()) {
    for (const edge of list) {
      if (siblings.length >= 5) break;
      const toFile = edge.to && edge.to.path;
      if (!toFile || !chainFileOwners.has(toFile)) continue;
      const fromPath = edge.from && edge.from.path;
      const fromSym = edge.from && edge.from.symbol;
      if (!fromPath || !fromSym || fromPath === rel) continue;
      if (seen.has(`${fromPath}\0${fromSym}`)) continue;
      const sibRaw = readFileText ? readFileText(fromPath) : null;
      if (!sibRaw) continue;
      const [rs, re] = byPath ? resolveRange(byPath, fromPath, fromSym, edge.from.line) : [edge.from.line || 1, (edge.from.line || 1) + 20];
      const entry = detectEntrypoint(fromPath, sibRaw, rs, re, { symbol: fromSym });
      if (entry) pushSib(fromPath, fromSym, edge.from.line || rs, entry, extractTags(linesOf(sibRaw), rs, re));
    }
  }
  return siblings;
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function lineAtOffset(text, index) {
  let n = 1;
  for (let i = 0; i < index && i < text.length; i += 1) if (text[i] === '\n') n += 1;
  return n;
}

// Lightweight type hierarchy builder from indexes (avoids requiring impact.js).
function buildTypeHierarchy(indexes) {
  const hierarchyMaps = graphIndex.buildHierarchyMaps(indexes);
  const returnTypes = graphIndex.buildMethodReturnTypes(indexes);
  const supersOf = new Map();
  const implsOf = new Map();
  for (const [k, s] of hierarchyMaps.supers.entries()) supersOf.set(k, [...s]);
  for (const [k, s] of hierarchyMaps.concreteSubtypes.entries()) implsOf.set(k, [...s]);
  return { supersOf, implsOf, ancestorsOf: hierarchyMaps.ancestorsOf, hierarchyMaps, returnTypes };
}

function enclosingMethodInIndex(idx, line) {
  const hits = (idx.methods || []).filter((m) => m.start <= line && line <= (m.end || m.start));
  if (!hits.length) return null;
  hits.sort((a, b) => b.start - a.start);
  return hits[0];
}

// Bounded reverse caller search in `indexes` (used for DI interfaces and hops > 3).
function findReverseCallersInIndexes(node, indexes, hierarchy, { maxInterfaces = 6, maxCallers = 8, inverted = null, gaps = [] } = {}) {
  const methodName = shortMethod(node && node.symbol);
  if (!methodName || !Array.isArray(indexes) || !indexes.length) return [];
  const owner = ownerOfSymbol(node.symbol);
  const supertypes = owner && hierarchy && hierarchy.ancestorsOf
    ? [...hierarchy.ancestorsOf(owner)].slice(0, maxInterfaces)
    : (owner && hierarchy && hierarchy.supersOf ? (hierarchy.supersOf.get(owner) || []).slice(0, maxInterfaces) : []);
  if(owner && hierarchy?.ancestorsOf?.(owner)?.size>maxInterfaces) gaps.push({reason:'INTERFACE_LIMIT',seed:node.symbol,limit:maxInterfaces});
  const candidateTypes = new Set([owner, ...supertypes].filter(Boolean));
  const callRe = new RegExp(`(^|[^\\w$])(${escapeRe(methodName)})\\s*\\(`, 'g');
  const short=methodName.length<3;
  const rawCands = (inverted && !short ? inverted.lookup(methodName) : indexes).filter((idx) => idx && idx.path && !isTestPath(idx.path));
  let candidates = rawCands;
  if (rawCands.length > 150) {
    gaps.push({reason:'INDEX_SCOPE_LIMIT',seed:node.symbol});
    const prio = [];
    const rest = [];
    for (const idx of rawCands) {
      const impHit = [...candidateTypes].some((t) => (idx.imports || []).some((im) => {
        const s = typeof im === 'string' ? im : (im && (im.from || im.module || ''));
        return s && s.includes(t);
      }));
      if (impHit || idx.path === node.path) prio.push(idx);
      else rest.push(idx);
    }
    candidates = [...prio, ...rest.slice(0, Math.max(0, 150 - prio.length))];
  }
  if (candidates !== indexes && candidates.length) {
    require('./repo-brain').hydrateTexts(candidates);
  }
  const out = [];
  const seen = new Set();

  for (const idx of candidates) {
    if (!idx || !idx.path || isTestPath(idx.path) || !idx.text) continue;
    for (const m of idx.text.matchAll(callRe)) {
      if (out.length >= maxCallers) break;
      const at = m.index + m[1].length;
      const line = lineAtOffset(idx.text, at);
      if ((idx.methods || []).some((d) => d.name === methodName && d.start === line)) continue;
      const prev = idx.text.slice(Math.max(0, at - 200), at);
      if (/\b(def|function|func|fun|fn)\s+$/.test(prev)) continue;
      if (idx.lang === 'java' && /[\w$>\]]\s+$/.test(prev) && !/\b(return|new|else|throw|case|yield|await|assert)\s+$/.test(prev)) continue;
      const receiver = (/([A-Za-z_$][\w$]*)\s*(?:\.|::)\s*$/.exec(prev) || [])[1];
      if (receiver && /^[A-Z]/.test(receiver) && candidateTypes.size && !candidateTypes.has(receiver) && !/^[A-Z0-9_]+$/.test(receiver)) continue;

      const enc = enclosingMethodInIndex(idx, line);
      if(short && !(receiver && idx.vars?.get(receiver)?.has(owner)) && !(idx.path===node.path&&enc?.owner===owner&&!receiver)) continue;
      let via = null;
      if (candidateTypes.size) {
        const varTypes = receiver && idx.vars && typeof idx.vars.get === 'function' ? idx.vars.get(receiver) : null;
        if (varTypes && varTypes.size) {
          if (owner && varTypes.has(owner)) via = 'index-hop';
          else if (supertypes.some((st) => varTypes.has(st))) via = 'di-interface';
          else continue;
        } else if (!receiver && hierarchy && hierarchy.returnTypes) {
          const chained = graphIndex.resolveChainedReceiver(idx, prev, hierarchy.returnTypes, hierarchy.hierarchyMaps, enc ? enc.owner : null);
          if (chained && chained.size) {
            if (owner && chained.has(owner)) via = 'index-hop';
            else if (supertypes.some((st) => chained.has(st))) via = 'di-interface';
            else continue;
          } else {
            const textHasSuper = supertypes.some((st) => new RegExp(`\\b${escapeRe(st)}\\b`).test(idx.text));
            const textHasOwner = owner && new RegExp(`\\b${escapeRe(owner)}\\b`).test(idx.text);
            if (textHasSuper) via = 'di-interface';
            else if (textHasOwner || idx.path === node.path) via = 'index-hop';
            else continue;
          }
        } else {
          const textHasSuper = supertypes.some((st) => new RegExp(`\\b${escapeRe(st)}\\b`).test(idx.text));
          const textHasOwner = owner && new RegExp(`\\b${escapeRe(owner)}\\b`).test(idx.text);
          if (textHasSuper) via = 'di-interface';
          else if (textHasOwner || idx.path === node.path) via = 'index-hop';
          else continue;
        }
      } else {
        via = 'index-hop';
      }

      const sym = enc ? (enc.owner ? `${enc.owner}.${enc.name}` : enc.name) : '(top level)';
      if (idx.path === node.path && sym === node.symbol) continue;
      const k = `${idx.path}\0${sym}\0${line}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({
        path: idx.path,
        symbol: sym,
        line,
        start: enc ? enc.start : line,
        end: enc ? (enc.end || line) : line,
        via,
      });
    }
    if (out.length >= maxCallers) {
      gaps.push({reason:'CALLER_LIMIT',seed:node.symbol,limit:maxCallers});
      break;
    }
  }
  return out;
}

// Normalized sink collector + bounded Forward BFS down through helper/service/interface callees.
function collectForwardSinks({ chainNodes, callees, indexes = [], hierarchy = null, readFileText, parsed, entrypoint = null, maxForwardHops = 3, gaps = [] }) {
  const MAX_SINKS = 12;
  const sinks = [];
  const seen = new Set();
  const baseInTx = Boolean(
    (entrypoint && (entrypoint.tags || []).includes('tx')) ||
    (chainNodes || []).some((n) => (n.tags || []).includes('tx')),
  );

  // Detect transactional outbox guards anywhere along chain + reachable code.
  let outboxGuarded = false;
  const checkOutboxGuard = (txt) => {
    if (!outboxGuarded && txt && OUTBOX_GUARD_RE.test(txt)) outboxGuarded = true;
  };
  for (const n of chainNodes || []) {
    const raw = readFileText(n.path);
    if (!raw) continue;
    const all = linesOf(raw);
    const slice = all.slice(Math.max(0, (n.start || 1) - 7), Math.min(all.length, n.end || (n.start || 1) + 40)).join('\n');
    checkOutboxGuard(slice);
  }

  const pushSink = (sink) => {
    const key = `${sink.kind}\0${sink.symbol}\0${sink.path || ''}\0${sink.line || 0}`;
    if (seen.has(key) || sinks.length >= MAX_SINKS) return;
    seen.add(key);
    sinks.push({
      kind: sink.kind,
      symbol: sink.symbol,
      path: sink.path || null,
      line: sink.line || null,
      ...(sink.snippet ? { snippet: sink.snippet } : {}),
      depth: Number.isInteger(sink.depth) ? sink.depth : 0,
      ...(sink.via_symbol ? { via_symbol: sink.via_symbol } : {}),
      in_tx: Boolean(sink.in_tx),
      outbox_guarded: sink.kind === 'Event/Outbox' ? Boolean(sink.outbox_guarded) : false,
    });
  };

  const chainFiles = new Set((chainNodes || []).map((n) => n.path));
  const cards = (callees && callees.cards) || [];
  for (const card of cards) {
    if (!card || !card.location) continue;
    const locMatch = /^(?:\[[^\]]+\]\s+)?([^:\s]+):(\d+)/.exec(card.location);
    const cardPath = locMatch ? locMatch[1] : null;
    const cardLine = locMatch ? Number(locMatch[2]) : null;
    const cardText = `${card.symbol || ''}\n${(card.lines || []).join('\n')}`;
    checkOutboxGuard(cardText);
    let kind = null;
    if (/Repository|Mapper|Dao|Jdbc|EntityManager|\.(?:save|delete|update|insert|persist)\b|INSERT\s+INTO|UPDATE\s+|DELETE\s+FROM/i.test(cardText)) {
      kind = 'DB-write';
    } else if (/Outbox|Kafka|Rabbit|Publisher|Event|Broker/i.test(cardText)) {
      kind = 'Event/Outbox';
    } else if (/RestTemplate|WebClient|HttpClient|Feign/i.test(cardText)) {
      kind = 'External-HTTP';
    }
    if (!kind) continue;
    const linked = (cardPath && chainFiles.has(cardPath)) || (callees && (callees.traitsByCall || []).some((t) => chainFiles.has(t.file) && t.location === card.location));
    if (linked) pushSink({ kind, symbol: card.symbol || cardPath, path: cardPath, line: cardLine, depth: 1, in_tx: baseInTx, outbox_guarded: outboxGuarded });
  }

  const addedByFile = new Map();
  for (const f of parsed || []) {
    if (!f || !chainFiles.has(f.path)) continue;
    const arr = [];
    for (const h of f.hunks || []) {
      for (const l of h.lines || []) if (l.type === '+') arr.push({ line: l.new_line, text: l.text });
    }
    addedByFile.set(f.path, arr);
  }

  for (const node of chainNodes || []) {
    const raw = readFileText(node.path);
    if (!raw) continue;
    const all = linesOf(raw);
    const startIdx = Math.max(0, (node.start || 1) - 1);
    const endIdx = Math.min(all.length, Math.max(startIdx + 1, node.end || startIdx + 30));
    const nodeInTx = baseInTx || (node.tags || []).includes('tx');
    for (let i = startIdx; i < endIdx && sinks.length < MAX_SINKS; i += 1) {
      const lineText = all[i];
      if (/^\s*(?:\/\/|\/\*|\*|#)/.test(lineText)) continue;
      for (const { kind, re } of SINK_PATTERNS) {
        re.lastIndex = 0;
        const m = re.exec(lineText);
        if (m) {
          pushSink({
            kind,
            symbol: m[0].replace(/\($/, '').trim(),
            path: node.path,
            line: i + 1,
            snippet: lineText.trim().slice(0, 120),
            depth: 0,
            via_symbol: node.symbol,
            in_tx: nodeInTx,
            outbox_guarded: outboxGuarded,
          });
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
          if (m) {
            pushSink({
              kind,
              symbol: m[0].replace(/\($/, '').trim(),
              path: node.path,
              line: l.line,
              snippet: l.text.trim().slice(0, 120),
              depth: 0,
              via_symbol: node.symbol,
              in_tx: nodeInTx,
              outbox_guarded: outboxGuarded,
            });
          }
        }
      }
    }
  }

  // Forward BFS (depth 1..maxForwardHops) through repo indexes from changed nodes (or chain tail).
  if (maxForwardHops > 0 && Array.isArray(indexes) && indexes.length) {
    const idxByPath = new Map(indexes.filter((x) => x && x.path).map((x) => [x.path, x]));
    const methodsByName = new Map();
    for (const idx of indexes) {
      if (!idx || !idx.path || isTestPath(idx.path)) continue;
      for (const m of idx.methods || []) {
        if (m.owner && m.name === m.owner) continue;
        if (!methodsByName.has(m.name)) methodsByName.set(m.name, []);
        methodsByName.get(m.name).push({ idx, m });
      }
    }

    const changed = (chainNodes || []).filter((n) => n.changed);
    const seeds = changed.length ? changed : (chainNodes || []).slice(-1);
    const queue = [];
    const visited = new Set();
    for (const s of seeds) {
      const k = `${s.path}\0${s.symbol}`;
      visited.add(k);
      const localTx = baseInTx || (s.tags || []).includes('tx');
      queue.push({ path: s.path, symbol: s.symbol, start: s.start, end: s.end, depth: 0, inTx: localTx, viaSymbol: s.symbol });
    }

    while (queue.length && visited.size < 40 && sinks.length < MAX_SINKS) {
      const cur = queue.shift();
      if (cur.depth >= maxForwardHops) continue;
      const raw = readFileText(cur.path) || (idxByPath.get(cur.path) && idxByPath.get(cur.path).text) || null;
      if (!raw) continue;
      const curIdx = idxByPath.get(cur.path);
      const all = linesOf(raw);
      const sIdx = Math.max(0, (cur.start || 1) - 1);
      const eIdx = Math.min(all.length, Math.max(sIdx + 1, cur.end || sIdx + 40));
      const bodyText = all.slice(sIdx, eIdx).join('\n');
      checkOutboxGuard(all.slice(Math.max(0, sIdx - 6), eIdx).join('\n'));
      const curTags = extractTags(all, cur.start, cur.end);
      const curInTx = cur.inTx || curTags.includes('tx');

      const seenCalls = new Set();
      for (const m of bodyText.matchAll(/(?:([A-Za-z_$][\w$]*)\s*\.\s*)?([a-z_$][\w$]*)\s*\(/g)) {
        const recv = m[1] || '';
        const callName = m[2];
        if (!callName || /^(if|for|while|switch|catch|return|new|throw|super|this|assert|log|debug|info|warn|error)$/.test(callName)) continue;
        const callKey = `${recv}.${callName}`;
        if (seenCalls.has(callKey)) continue;
        seenCalls.add(callKey);

        let targetTypes = null;
        if (recv && recv !== 'this' && recv !== 'self' && curIdx && curIdx.vars && typeof curIdx.vars.get === 'function') {
          const vt = curIdx.vars.get(recv);
          if (vt && vt.size) targetTypes = [...vt];
        } else if (!recv || recv === 'this' || recv === 'self') {
          const curOwner = ownerOfSymbol(cur.symbol);
          if (curOwner) targetTypes = [curOwner];
        }

        const expandedTypes = new Set(targetTypes || []);
        if (targetTypes && hierarchy && hierarchy.implsOf) {
          for (const t of targetTypes) {
            if(hierarchy.implsOf.get(t)?.length>3) gaps.push({reason:'DISPATCH_LIMIT',seed:t,limit:3});
            for (const impl of (hierarchy.implsOf.get(t) || []).slice(0, 3)) expandedTypes.add(impl);
          }
        }

        for (const cand of methodsByName.get(callName) || []) {
          const { idx: cIdx, m: cm } = cand;
          const cSym = cm.owner ? `${cm.owner}.${cm.name}` : cm.name;
          if (expandedTypes.size) {
            if (!cm.owner || !expandedTypes.has(cm.owner)) continue;
          } else if (cIdx.path !== cur.path) {
            continue;
          }
          const cKey = `${cIdx.path}\0${cSym}`;
          if (visited.has(cKey)) continue;
          visited.add(cKey);

          const cRaw = readFileText(cIdx.path) || cIdx.text || '';
          const cAll = linesOf(cRaw);
          const csIdx = Math.max(0, (cm.start || 1) - 1);
          const ceIdx = Math.min(cAll.length, Math.max(csIdx + 1, cm.end || csIdx + 40));
          const cAboveAndBody = cAll.slice(Math.max(0, csIdx - 6), ceIdx).join('\n');
          checkOutboxGuard(cAboveAndBody);
          const cTags = extractTags(cAll, cm.start, cm.end);
          const nextInTx = curInTx || cTags.includes('tx');
          const nextDepth = cur.depth + 1;

          for (let i = csIdx; i < ceIdx && sinks.length < MAX_SINKS; i += 1) {
            const lineText = cAll[i];
            if (/^\s*(?:\/\/|\/\*|\*|#)/.test(lineText)) continue;
            for (const { kind, re } of SINK_PATTERNS) {
              re.lastIndex = 0;
              const sm = re.exec(lineText);
              if (sm) {
                pushSink({
                  kind,
                  symbol: sm[0].replace(/\($/, '').trim(),
                  path: cIdx.path,
                  line: i + 1,
                  snippet: lineText.trim().slice(0, 120),
                  depth: nextDepth,
                  via_symbol: cSym,
                  in_tx: nextInTx,
                  outbox_guarded: outboxGuarded,
                });
              }
            }
          }

          if(nextDepth===maxForwardHops && /\w+\s*\(/.test(cAll.slice(csIdx+1,ceIdx).join('\n'))) gaps.push({reason:'FORWARD_LIMIT',seed:cSym});
          if (nextDepth < maxForwardHops) {
            queue.push({ path: cIdx.path, symbol: cSym, start: cm.start, end: cm.end, depth: nextDepth, inTx: nextInTx, viaSymbol: cSym });
          }
        }
      }
    }
    if(queue.length) gaps.push({reason:'FORWARD_LIMIT',remaining:queue.length});
  }

  // Re-sync final outbox_guarded state onto any Event/Outbox sink discovered prior to finding the outbox guard.
  if (outboxGuarded) {
    for (const s of sinks) if (s.kind === 'Event/Outbox') s.outbox_guarded = true;
  }
  if(sinks.length>=MAX_SINKS) gaps.push({reason:"SINK_LIMIT"});
  return sinks;
}

// 0-token Global Guard & Middleware Extractor across Spring, Express/NestJS, FastAPI, and Django.
function extractGlobalGuards(indexes, readFileText = () => null) {
  const MAX_GUARDS = 16;
  const guards = [];
  const seen = new Set();
  const pushGuard = (g) => {
    const key = `${g.framework}\0${g.kind}\0${g.path}\0${g.line}\0${g.route_prefix || ''}\0${g.detail}`;
    if (seen.has(key) || guards.length >= MAX_GUARDS) return;
    seen.add(key);
    guards.push({
      framework: g.framework,
      kind: g.kind,
      path: g.path,
      line: g.line || 1,
      route_prefix: g.route_prefix || null,
      permit_all: Boolean(g.permit_all),
      detail: String(g.detail || '').slice(0, 140),
    });
  };

  const GLOBAL_GUARD_HINT_RE = /SecurityFilterChain|HttpSecurity|@EnableMethodSecurity|@(?:Rest)?ControllerAdvice\b|(?:app|router)\.use\s*\(|APP_GUARD|useGlobalGuards|useGlobalFilters|APIRouter\s*\(|add_middleware\s*\(|MIDDLEWARE\s*=|DEFAULT_PERMISSION_CLASSES/;
  const guardCandidates = (indexes || []).filter((idx) => idx && idx.path && !isTestPath(idx.path) && (idx.flags ? idx.flags.guard : true));
  if (guardCandidates.length && guardCandidates.length <= 200) {
    require('./repo-brain').hydrateTexts(guardCandidates);
  }
  for (const idx of guardCandidates) {
    if (guards.length >= MAX_GUARDS) break;
    if (idx.text && !GLOBAL_GUARD_HINT_RE.test(idx.text)) continue;
    const raw = (readFileText && readFileText(idx.path)) || idx.text || '';
    if (!raw) continue;
    const lines = linesOf(raw);

    // 1. Spring Security & Global ControllerAdvice
    if (/SecurityFilterChain|HttpSecurity|@EnableMethodSecurity|@(?:Rest)?ControllerAdvice\b/.test(raw)) {
      for (let i = 0; i < lines.length && guards.length < MAX_GUARDS; i += 1) {
        const line = lines[i];
        if (/@(?:Rest)?ControllerAdvice\b/.test(line)) {
          pushGuard({ framework: 'spring', kind: 'error_handler', path: idx.path, line: i + 1, detail: line.trim() });
          continue;
        }
        if (/@EnableMethodSecurity\b/.test(line)) {
          pushGuard({ framework: 'spring', kind: 'auth', path: idx.path, line: i + 1, detail: line.trim() });
          continue;
        }
        const rm = /\.(?:requestMatchers|antMatchers|mvcMatchers)\s*\(\s*["']([^"']+)["']/.exec(line);
        if (rm) {
          const slice = lines.slice(i, Math.min(lines.length, i + 2)).join(' ');
          const permitAll = /\.permitAll\s*\(/.test(slice);
          const isAuth = /\.(?:authenticated|hasRole|hasAnyRole|hasAuthority|hasAnyAuthority)\s*\(/.test(slice);
          if (permitAll || isAuth) {
            pushGuard({
              framework: 'spring',
              kind: 'auth',
              path: idx.path,
              line: i + 1,
              route_prefix: rm[1],
              permit_all: permitAll,
              detail: slice.trim(),
            });
          }
          continue;
        }
        if (/\.anyRequest\s*\(\s*\)\s*\.\s*(?:authenticated|hasRole|hasAuthority)\s*\(/.test(line)) {
          pushGuard({ framework: 'spring', kind: 'auth', path: idx.path, line: i + 1, route_prefix: '/**', detail: line.trim() });
        }
      }
    }

    // 2. Express / Koa middleware & NestJS guards
    if (/(?:app|router)\.use\s*\(|APP_GUARD|useGlobalGuards|useGlobalFilters/.test(raw)) {
      for (let i = 0; i < lines.length && guards.length < MAX_GUARDS; i += 1) {
        const line = lines[i];
        if (/\b(?:APP_GUARD|useGlobalGuards)\b/.test(line)) {
          pushGuard({ framework: 'nestjs', kind: 'auth', path: idx.path, line: i + 1, route_prefix: '/**', detail: line.trim() });
          continue;
        }
        if (/\buseGlobalFilters\b/.test(line)) {
          pushGuard({ framework: 'nestjs', kind: 'error_handler', path: idx.path, line: i + 1, detail: line.trim() });
          continue;
        }
        const um = /\b(?:app|router)\.use\s*\(([^)]+)\)/.exec(line);
        if (um && /(?:auth|jwt|verify|protect|session|guard|csrf|rateLimit)/i.test(um[1])) {
          const pMatch = /^\s*["']([^"']+)["']\s*,/.exec(um[1]);
          pushGuard({
            framework: 'express',
            kind: 'auth',
            path: idx.path,
            line: i + 1,
            route_prefix: pMatch ? pMatch[1] : '/**',
            detail: line.trim(),
          });
        }
      }
    }

    // 3. FastAPI APIRouter(dependencies=...) & add_middleware(...)
    if (/APIRouter\s*\(|add_middleware\s*\(/.test(raw)) {
      for (let i = 0; i < lines.length && guards.length < MAX_GUARDS; i += 1) {
        const slice = lines.slice(i, Math.min(lines.length, i + 4)).join(' ');
        if (/APIRouter\s*\(/.test(lines[i]) && /dependencies\s*=/.test(slice)) {
          const pfx = /prefix\s*=\s*["']([^"']+)["']/.exec(slice);
          pushGuard({ framework: 'fastapi', kind: 'auth', path: idx.path, line: i + 1, route_prefix: pfx ? pfx[1] : null, detail: lines[i].trim() });
        } else if (/add_middleware\s*\([^)]*(?:Auth|Jwt|Security|CSRF|Session)/i.test(lines[i])) {
          pushGuard({ framework: 'fastapi', kind: 'auth', path: idx.path, line: i + 1, route_prefix: '/**', detail: lines[i].trim() });
        }
      }
    }

    // 4. Django MIDDLEWARE / DEFAULT_PERMISSION_CLASSES
    if (/MIDDLEWARE\s*=|DEFAULT_PERMISSION_CLASSES/.test(raw)) {
      for (let i = 0; i < lines.length && guards.length < MAX_GUARDS; i += 1) {
        const line = lines[i];
        if (/MIDDLEWARE\s*=/.test(line)) {
          const slice = lines.slice(i, Math.min(lines.length, i + 15)).join(' ');
          if (/AuthenticationMiddleware|LoginRequiredMiddleware/.test(slice)) {
            pushGuard({ framework: 'django', kind: 'auth', path: idx.path, line: i + 1, route_prefix: '/**', detail: 'Django AuthenticationMiddleware' });
          }
        }
        if (/DEFAULT_PERMISSION_CLASSES/.test(line)) {
          const slice = lines.slice(i, Math.min(lines.length, i + 5)).join(' ');
          if (/IsAuthenticated|IsAdminUser|DjangoModelPermissions/.test(slice)) {
            pushGuard({ framework: 'django', kind: 'auth', path: idx.path, line: i + 1, route_prefix: '/**', detail: 'DRF DEFAULT_PERMISSION_CLASSES' });
          }
        }
      }
    }
  }
  return guards;
}

function routeCoveredByGuard(routes, guard) {
  if (!guard || guard.kind !== 'auth') return false;
  if (!guard.route_prefix || guard.route_prefix === '/**' || guard.route_prefix === '/*') return !guard.permit_all;
  const pfx = String(guard.route_prefix).replace(/\*+$/, '').replace(/\/+$/, '');
  if (!pfx) return !guard.permit_all;
  return (routes || []).some((r) => String(r || '').startsWith(pfx));
}

function guardsMatchingFlow(allGuards, flow) {
  const routes = (flow && flow.entrypoint && flow.entrypoint.routes) || [];
  const p = (flow && flow.entrypoint && flow.entrypoint.path) || '';
  const fw = /\.py$/i.test(p) ? ['fastapi', 'django'] : /\.[jt]sx?$/i.test(p) ? ['express', 'nestjs'] : ['spring'];
  return (allGuards || []).filter((g) => {
    if (!fw.includes(g.framework)) return false;
    if (g.kind !== 'auth') return true;
    if (!g.route_prefix || g.route_prefix === '/**' || g.route_prefix === '/*') return true;
    return routeCoveredByGuard(routes, g);
  });
}

function collectDownstreamRepos(impact, chainNodes, entry) {
  const targets = new Set((chainNodes || []).map((n) => `${n.path}\0${n.symbol}`));
  if (entry && entry.path && entry.symbol) targets.add(`${entry.path}\0${entry.symbol}`);
  const out = [];
  const seen = new Set();
  for (const e of (impact && impact.edges) || []) {
    if (!e || !e.repo || !e.to || !e.from) continue;
    const keyTarget = `${e.to.path}\0${e.to.symbol}`;
    if (!targets.has(keyTarget)) continue;
    const dedup = `${e.repo}\0${e.from.path}\0${e.from.symbol}`;
    if (seen.has(dedup) || out.length >= 5) continue;
    seen.add(dedup);
    out.push({
      repo: e.repo,
      caller_path: e.from.path,
      caller_symbol: e.from.symbol,
      line: e.from.line || null,
      target_symbol: e.to.symbol,
    });
  }
  return out;
}

// Wave 4 + Phase 2 0-token Flow-Invariant detector: emits added-line leads into lead_verdicts triage.
function detectFlowInvariants(flowData, { parsed = [], readFileText = () => null, dbSchema = null, implicitSpec = null } = {}) {
  const MAX_LEADS = 10;
  if (!flowData) return [];
  const allFlows = [...(flowData.flows || []), ...(flowData.witness_flows || [])].flatMap(f=>
    f.paths?.length?f.paths.map(p=>({...f,chain:p.nodes,sinks:p.sinks.map(s=>
      f.sinks?.some(x=>x.path===s.path&&x.line===s.line&&x.kind===s.kind&&x.outbox_guarded)
        ? {...s,outbox_guarded:true} : s)})): [f]);
  if (!allFlows.length && !(parsed && parsed.length)) return [];

  const addedByFile = new Map();
  for (const f of parsed || []) {
    if (!f || !f.path) continue;
    const set = new Set();
    for (const h of f.hunks || []) {
      for (const l of h.lines || []) if (l.type === '+') set.add(l.new_line);
    }
    addedByFile.set(f.path, set);
  }
  const hasAddedLine = (file, line) => Boolean(file && line && addedByFile.get(file) && addedByFile.get(file).has(line));
  const rangeHasAdded = (file, start, end) => {
    const set = addedByFile.get(file);
    if (!set || !set.size) return false;
    const lo = Math.max(1, (start || 1) - 3);
    const hi = Math.max(lo, end || start || lo);
    for (const l of set) if (l >= lo && l <= hi) return true;
    return false;
  };
  const firstAddedInRange = (file, start, end, fallback) => {
    const set = addedByFile.get(file);
    if (set && set.size) {
      const lo = Math.max(1, (start || 1) - 3);
      const hi = Math.max(lo, end || start || lo);
      for (const l of [...set].sort((a, b) => a - b)) if (l >= lo && l <= hi) return l;
    }
    return fallback || 1;
  };

  const leads = [];
  const seen = new Set();
  const pushLead = (lead) => {
    const key = `${lead.rule}\0${lead.path}\0${lead.line}`;
    if (seen.has(key) || leads.length >= MAX_LEADS) return;
    seen.add(key);
    leads.push({ ...lead, on_added_line: true });
  };

  const isMutationEntryLabel = (label) => /\b(?:POST|PUT|DELETE|PATCH)\b/i.test(String(label || ''));
  const topGuards = Array.isArray(flowData.global_guards) ? flowData.global_guards : [];

  for (const flow of allFlows) {
    const ep = flow.entrypoint || {};
    const chain = flow.chain || [];
    const sinks = flow.sinks || [];
    const flowGuards = [...(flow.global_guards || []), ...topGuards];
    const epNode = chain[0] && chain[0].path === ep.path && chain[0].symbol === ep.symbol ? chain[0] : null;
    const epStart = epNode ? epNode.start : ep.line;
    const epEnd = epNode ? epNode.end : (ep.line || 1) + 15;
    const epChanged = hasAddedLine(ep.path, ep.line) || rangeHasAdded(ep.path, epStart, epEnd);

    // 1. arw.flow.missing-sibling-auth: new/changed mutation entrypoint lacks auth while >=2 mutation siblings have auth and no matching non-permitAll global guard covers it.
    const isMutation = isMutationEntryLabel(ep.label) || sinks.some((s) => s.kind === 'DB-write');
    if (epChanged && ep.kind === 'HTTP' && isMutation && !(ep.tags || []).includes('auth')) {
      const permitExplicit = flowGuards.some((g) => g.permit_all && routeCoveredByGuard(ep.routes, g));
      const protectedGlobally = !permitExplicit && flowGuards.some((g) => !g.permit_all && routeCoveredByGuard(ep.routes, g));
      if (!protectedGlobally) {
        const authSibs = (flow.siblings || []).filter((s) => {
          if (!isMutationEntryLabel(s.label)) return false;
          if (Array.isArray(s.tags) && s.tags.includes('auth')) return true;
          const raw = readFileText(s.path);
          if (!raw) return false;
          const tags = extractTags(linesOf(raw), s.line, s.line + 5);
          return tags.includes('auth');
        });
        if (authSibs.length >= 2) {
          const citeLine = firstAddedInRange(ep.path, epStart, epEnd, ep.line);
          pushLead({
            path: ep.path,
            line: citeLine,
            rule: 'arw.flow.missing-sibling-auth',
            message: `${ep.label || ep.symbol} has no auth annotation or matching global auth guard, while ${authSibs.length} sibling mutation endpoint(s) enforce auth`,
          });
        }
      }
    }

    // 2. arw.flow.missing-sibling-tx: changed DB-write method/entrypoint lacks [tx] and isn't inside caller tx, while >=2 sibling DB-write methods in same file have [tx].
    const dbWrites = sinks.filter((s) => s.kind === 'DB-write');
    if (dbWrites.length) {
      const targetNode = chain.find((n) => n.changed && !(n.tags || []).includes('tx')) || (epChanged && !(ep.tags || []).includes('tx') ? epNode : null);
      if (targetNode) {
        const inCallerTx = (ep.tags || []).includes('tx') || dbWrites.some((s) => s.in_tx);
        const ownerRaw = readFileText(targetNode.path);
        const targetIsInTx = inCallerTx && !(targetNode.path === ep.path && targetNode.symbol === ep.symbol);
        if (!targetIsInTx && ownerRaw) {
          const allLines = linesOf(ownerRaw);
          let txSiblingWrites = 0;
          for (let i = 0; i < allLines.length; i += 1) {
            if (!/@Transactional\b|@transaction\.atomic\b/.test(allLines[i])) continue;
            const win = allLines.slice(i, Math.min(allLines.length, i + 12)).join('\n');
            if (WRITE_OR_VALID_CALL_RE.test(win)) txSiblingWrites += 1;
          }
          if (txSiblingWrites >= 2 && rangeHasAdded(targetNode.path, targetNode.start, targetNode.end)) {
            pushLead({
              path: targetNode.path,
              line: firstAddedInRange(targetNode.path, targetNode.start, targetNode.end, targetNode.line),
              rule: 'arw.flow.missing-sibling-tx',
              message: `${targetNode.symbol} performs DB writes without @Transactional while ${txSiblingWrites} sibling write method(s) in the same class are transactional`,
            });
          }
        }
      }
    }

    // 3. arw.flow.http-in-tx: External-HTTP sink invoked inside active transaction on a changed flow.
    const flowHasChange = epChanged || chain.some((n) => n.changed && rangeHasAdded(n.path, n.start, n.end)) || sinks.some((s) => hasAddedLine(s.path, s.line));
    if (flowHasChange) {
      for (const s of sinks) {
        if (s.kind !== 'External-HTTP' || !s.in_tx) continue;
        const chNode = chain.find((n) => n.changed && rangeHasAdded(n.path, n.start, n.end));
        const citePath = hasAddedLine(s.path, s.line) ? s.path : chNode ? chNode.path : ep.path;
        const citeLine = hasAddedLine(s.path, s.line) ? s.line : chNode ? firstAddedInRange(chNode.path, chNode.start, chNode.end, chNode.line) : firstAddedInRange(ep.path, epStart, epEnd, ep.line);
        if (!hasAddedLine(citePath, citeLine)) continue;
        pushLead({
          path: citePath,
          line: citeLine,
          rule: 'arw.flow.http-in-tx',
          message: `External HTTP call (${s.symbol} at ${s.path}:${s.line}) executes inside an active database transaction; network latency holds DB locks/connections`,
        });
        break;
      }

      // 4. arw.flow.event-in-tx-no-outbox: Event/Outbox publish alongside DB-write inside tx without outbox/afterCommit guard.
      const eventInTx = sinks.find((s) => s.kind === 'Event/Outbox' && s.in_tx && !s.outbox_guarded);
      if (eventInTx && dbWrites.length) {
        const chNode = chain.find((n) => n.changed && rangeHasAdded(n.path, n.start, n.end));
        const citePath = hasAddedLine(eventInTx.path, eventInTx.line) ? eventInTx.path : chNode ? chNode.path : ep.path;
        const citeLine = hasAddedLine(eventInTx.path, eventInTx.line) ? eventInTx.line : chNode ? firstAddedInRange(chNode.path, chNode.start, chNode.end, chNode.line) : firstAddedInRange(ep.path, epStart, epEnd, ep.line);
        if (hasAddedLine(citePath, citeLine)) {
          pushLead({
            path: citePath,
            line: citeLine,
            rule: 'arw.flow.event-in-tx-no-outbox',
            message: `Event publish (${eventInTx.symbol} at ${eventInTx.path}:${eventInTx.line}) shares a transaction with DB writes without @TransactionalEventListener / afterCommit / transactional outbox`,
          });
        }
      }
    }

    // 5. arw.flow.unprotected-state-mutation: PR writes a terminal lifecycle state
    // while unchanged entity-sibling mutator(s) mutate the aggregate/child entity without checking status.
    const entSibs = Array.isArray(flow.entity_siblings) ? flow.entity_siblings : [];
    if (flowHasChange && entSibs.length) {
      const flowFiles = new Set(flow.files || []);
      let stateHit = null;
      for (const pf of parsed || []) {
        if (!pf || !pf.path || isTestPath(pf.path) || !flowFiles.has(pf.path)) continue;
        for (const h of pf.hunks || []) {
          for (const l of h.lines || []) {
            if (l.type !== '+') continue;
            const m = TERMINAL_STATE_WRITE_RE.exec(l.text || '');
            if (m) {
              stateHit = { path: pf.path, line: l.new_line, state: (m[1] || m[2]).toUpperCase() };
              break;
            }
          }
          if (stateHit) break;
        }
        if (stateHit) break;
      }
      if (stateHit) {
        const changedSet = new Set(flow.changed_files || []);
        const unguarded = [];
        for (const es of entSibs) {
          if (!es || !es.path || !Number.isInteger(es.line) || isTestPath(es.path) || changedSet.has(es.path)) continue;
          const sibText = readFileText(es.path);
          if (!sibText) continue;
          const sibLines = linesOf(sibText);
          const sLo = Math.max(0, es.line - 4);
          const sHi = Math.min(sibLines.length, es.line + 32);
          const bodySlice = sibLines.slice(sLo, sHi).join('\n');
          const isMutator = SIBLING_MUTATOR_RE.test(es.label || '') || SIBLING_MUTATOR_RE.test(bodySlice);
          if (!isMutator) continue;
          if (!STATUS_GUARD_RE.test(bodySlice)) {
            unguarded.push(`${es.symbol || es.label || 'sibling'} at ${es.path}:${es.line}`);
            if (unguarded.length >= 3) break;
          }
        }
        if (unguarded.length) {
          pushLead({
            path: stateHit.path,
            line: stateHit.line,
            rule: 'arw.flow.unprotected-state-mutation',
            message: `PR writes terminal state (${stateHit.state}) while unchanged entity sibling mutator(s) (${unguarded.join('; ')}) appear to mutate the entity without checking status/state; verify whether service, DB, or role guards prevent post-${stateHit.state} mutation`,
          });
        }
      }
    }

    // 6. arw.flow.auth-ownership-parity: changed mutation endpoint touches an entity with owner/userId field,
    // lacks endpoint auth and body ownership/auth check while sibling endpoints in scope enforce auth.
    const ownedEntities = (implicitSpec && !implicitSpec.skipped && implicitSpec.negative_guardrails && Array.isArray(implicitSpec.negative_guardrails.entities_with_owner))
      ? implicitSpec.negative_guardrails.entities_with_owner
      : [];
    const parityGroups = (implicitSpec && !implicitSpec.skipped && implicitSpec.sibling_parity && Array.isArray(implicitSpec.sibling_parity.groups))
      ? implicitSpec.sibling_parity.groups
      : [];
    if (epChanged && ep.kind === 'HTTP' && isMutation && !(ep.tags || []).includes('auth') && ownedEntities.length) {
      const permitExplicit = flowGuards.some((g) => g.permit_all && routeCoveredByGuard(ep.routes, g));
      const protectedGlobally = !permitExplicit && flowGuards.some((g) => !g.permit_all && routeCoveredByGuard(ep.routes, g));
      if (!protectedGlobally) {
        const epRaw = readFileText(ep.path) || '';
        const epLines = linesOf(epRaw);
        const bodySlice = epLines.slice(Math.max(0, (epStart || 1) - 1), Math.min(epLines.length, (epEnd || epStart || 1) + 25)).join('\n');
        const hasBodyOwnerCheck = /SecurityUtils|SecurityContext|getCurrentUser|Principal\b|Authentication\b|current_user|req\.user|owner/i.test(bodySlice);
        const touchedOwned = ownedEntities.find((oe) => epRaw.includes(oe.entity) || (oe.path && (flow.files || []).includes(oe.path)));
        const epDir = path.posix.dirname(ep.path);
        const group = parityGroups.find((g) => g.scope === `${epDir}/` || g.scope === ep.path);
        const hasParity = group && group.total_endpoints >= 2 && (group.auth_annotated / group.total_endpoints) >= 0.5;
        if (!hasBodyOwnerCheck && touchedOwned && hasParity) {
          pushLead({
            path: ep.path,
            line: firstAddedInRange(ep.path, epStart, epEnd, ep.line),
            rule: 'arw.flow.auth-ownership-parity',
            message: `${ep.label || ep.symbol} mutates owner-scoped entity ${touchedOwned.entity} without endpoint auth or ownership check, while ${group.auth_annotated}/${group.total_endpoints} sibling endpoints in ${group.scope} enforce auth`,
          });
        }
      }
    }
  }

  // 7. arw.flow.check-then-act-race: added lines introduce read-check + write on same repository/entity
  // without @Version, pessimistic @Lock, FOR UPDATE, explicit synchronization, or matching DB UNIQUE constraint.
  const READ_CHECK_RE = /\b[A-Za-z_]\w*(?:Repository|Repo|Dao|Store)?\.(?:existsBy\w+|findBy\w+|findOneBy\w+|countBy\w+|getStock\w*|getBalance\w*|getQuantity\w*|checkBalance\w*|hasStock\w*)\s*\(/i;
  const WRITE_ACT_RE = /\b([A-Za-z_]\w*(?:Repository|Repo|Dao|Store)?)\.(?:save|saveAll|saveAndFlush|update\w*|delete\w*|insert\w*|setStock\w*|setBalance\w*|setQuantity\w*|decrement\w*|deduct\w*)\s*\(/i;
  const LOCK_GUARD_RE = /@Version\b|@Lock\s*\(|FOR\s+UPDATE|\bsynchronized\b|ReentrantLock|\bAtomic(?:Integer|Long|Reference)\b/i;
  const dbUniqueList = (dbSchema && !dbSchema.skipped && Array.isArray(dbSchema.constraints))
    ? dbSchema.constraints.filter((c) => c.kind === 'unique')
    : [];

  for (const pf of parsed || []) {
    if (!pf || !pf.path || isTestPath(pf.path)) continue;
    const raw = readFileText(pf.path);
    if (!raw) continue;
    const lines = linesOf(raw);
    const addedSet = addedByFile.get(pf.path);
    if (!addedSet || !addedSet.size) continue;
    if (LOCK_GUARD_RE.test(raw)) continue;

    // Scan windows around added write lines (method-scale +-18 lines).
    for (const lineNo of [...addedSet].sort((a, b) => a - b)) {
      const lineTxt = lines[lineNo - 1] || '';
      if (/^\s*(?:\/\/|\/\*|\*|#)/.test(lineTxt)) continue;
      const wm = WRITE_ACT_RE.exec(lineTxt);
      if (!wm) continue;
      const winLo = Math.max(0, lineNo - 18);
      const winHi = Math.min(lines.length, lineNo + 4);
      const windowSlice = lines.slice(winLo, winHi).join('\n');
      const rm = READ_CHECK_RE.exec(windowSlice);
      if (!rm || LOCK_GUARD_RE.test(windowSlice)) continue;
      const targetHint = wm[1].replace(/(?:Repository|Repo|Dao|Store)$/i, '').toLowerCase();
      const matchedUnique = targetHint.length >= 3 && dbUniqueList.some((c) => {
        const tbl = String(c.table || '').replace(/_/g, '').toLowerCase();
        const firstCol = c.columns && c.columns[0] ? String(c.columns[0]).replace(/_/g, '').toLowerCase() : '';
        return Boolean(firstCol) && tbl.includes(targetHint) && windowSlice.toLowerCase().includes(`by${firstCol}`);
      });
      if (matchedUnique) continue;
      pushLead({
        path: pf.path,
        line: lineNo,
        rule: 'arw.flow.check-then-act-race',
        message: `Added check-then-act sequence (${rm[0].replace(/\($/, '')} -> ${wm[0].replace(/\($/, '')}) has no visible @Version / pessimistic @Lock / FOR UPDATE or matching DB UNIQUE constraint; verify TOCTOU concurrency safety`,
      });
      break;
    }
  }
  return leads.slice(0, MAX_LEADS);
}

// F2: Entity / Repository / State-Enum Anchored Sibling Discovery.
// Finds write/validation/mutating-entrypoint sites in unchanged production files
// that mutate or validate the same domain entities/repositories as the PR.
function computeEntitySiblings({ parsed, indexes, readFileText, changedFiles }) {
  if (!Array.isArray(indexes) || !indexes.length) return [];
  const counts = new Map();
  const scanText = (text) => {
    if (!text) return;
    ENTITY_NAME_RE.lastIndex = 0;
    for (const m of text.matchAll(ENTITY_NAME_RE)) {
      const name = m[1];
      if (GENERIC_ENTITIES.has(name) || name.length < 5) continue;
      counts.set(name, (counts.get(name) || 0) + 1);
    }
  };
  for (const f of parsed || []) {
    if (!f || !f.path || isTestPath(f.path)) continue;
    const raw = readFileText(f.path);
    if (raw) scanText(raw);
    for (const h of f.hunks || []) {
      for (const l of h.lines || []) if (l.type !== ' ') scanText(l.text);
    }
  }
  const topEntities = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 4)
    .map(([name]) => name);
  if (!topEntities.length) return [];

  const siblings = [];
  const seen = new Set();
  const inv = graphIndex.buildInvertedIndex(indexes);
  if (typeof inv.prefetch === 'function') inv.prefetch(topEntities);
  const candidateSet = new Set();
  for (const ent of topEntities) {
    for (const idx of inv.lookup(ent)) {
      if (!idx || !idx.path || isTestPath(idx.path) || changedFiles.has(idx.path)) continue;
      if (idx.flags && !idx.flags.write && !idx.flags.entry) continue;
      candidateSet.add(idx);
    }
  }
  const candidates = [...candidateSet];
  if (candidates.length && candidates !== indexes) require('./repo-brain').hydrateTexts(candidates);
  for (const idx of candidates) {
    if (siblings.length >= 5) break;
    if (!idx || !idx.path || isTestPath(idx.path) || changedFiles.has(idx.path)) continue;
    const text = idx.text || '';
    if (!text) continue;
    const matchedEntities = topEntities.filter((ent) => text.includes(ent));
    if (!matchedEntities.length) continue;
    if (!WRITE_OR_VALID_CALL_RE.test(text) && !NON_GET_ENTRY_RE.test(text)) continue;

    const lines = linesOf(text);
    const methods = idx.methods || [];
    for (const ent of matchedEntities) {
      if (siblings.length >= 5) break;
      const varHint = ent[0].toLowerCase() + ent.slice(1);
      // Scan methods (preferring non-GET entrypoints or methods containing a write/validation call on the entity).
      let found = null;
      for (const m of methods) {
        if (m.owner && m.name === m.owner) continue;
        const body = lines.slice(Math.max(0, m.start - 1), Math.min(lines.length, m.end || m.start)).join('\n');
        const above = lines.slice(Math.max(0, m.start - 6), m.start).join('\n');
        const touchesEnt = body.includes(ent) || body.includes(varHint);
        if (!touchesEnt) continue;
        // Skip pure read-only queries (findById/get/exists/count under @GET or without write calls).
        const hasWrite = WRITE_OR_VALID_CALL_RE.test(body);
        const isGetOnly = /@(?:GetMapping|GET)\b/.test(above) && !hasWrite;
        if (isGetOnly || !hasWrite) continue;
        const sym = m.owner ? `${m.owner}.${m.name}` : m.name;
        const entry = detectEntrypoint(idx.path, text, m.start, m.end, { symbol: sym, owner: m.owner, name: m.name });
        found = {
          entity: ent,
          path: idx.path,
          symbol: sym,
          line: m.start,
          label: entry ? entry.label : 'write/validate site',
        };
        break;
      }
      if (found) {
        const key = `${found.path}\0${found.symbol}`;
        if (!seen.has(key)) {
          seen.add(key);
          siblings.push(found);
        }
      }
    }
  }
  return siblings;
}

// F5: Async / Event / Topic Stitcher.
// Links emitted Kafka/Rabbit/Spring/Celery topics & event classes to listener methods across the repo.
function stitchAsyncConsumers({ chainNodes, indexes, readFileText, cwd = null, head = 'HEAD' }) {
  if (!Array.isArray(indexes) || !indexes.length) return [];
  let publisher;
  const tokens = [];
  const seenTok = new Set();
  const addTok = (kind, value) => {
    if (!value || value.length < 3) return;
    const key = `${kind}\0${value}`;
    if (!seenTok.has(key)) {
      seenTok.add(key);
      tokens.push({ kind, value, publisher });
    } else {
      const token=tokens.find(t=>t.kind===kind&&t.value===value);
      if(token.publisher?.path!==publisher.path||token.publisher?.start!==publisher.start) token.publisher=null;
    }
  };

  for (const node of chainNodes || []) {
    publisher={path:node.path,symbol:node.symbol,start:node.start};
    const raw = readFileText(node.path);
    if (!raw) continue;
    const all = linesOf(raw);
    const slice = all.slice(Math.max(0, (node.start || 1) - 1), Math.min(all.length, node.end || (node.start || 1) + 40)).join('\n');
    for (const m of slice.matchAll(/\b(?:kafkaTemplate\.send|rabbitTemplate\.convertAndSend|SendTo)\s*\(\s*"([^"]{3,80})"/g)) {
      addTok('topic', m[1]);
    }
    for (const m of slice.matchAll(/\b(?:publishEvent|emit)\s*\(\s*new\s+([A-Z][A-Za-z0-9_]*Event)\b/g)) {
      addTok('event', m[1]);
    }
    for (const m of slice.matchAll(/\b([a-zA-Z_]\w*)\.(?:delay|apply_async)\s*\(/g)) {
      addTok('task', m[1]);
    }
  }
  if (!tokens.length) return [];

  // idx.text has string literals blanked by stripJava/stripPython, so first filter
  // cheaply by flags.event (or EVENT_ENTRY_RE) without hydrating non-listener blobs.
  const listenerIdxs = indexes.filter((idx) => idx && idx.path && !isTestPath(idx.path) && (idx.flags ? idx.flags.event : EVENT_ENTRY_RE.test(idx.text || '')));
  if (!listenerIdxs.length) return [];

  const needRead = listenerIdxs.map((idx) => idx.path).filter((p) => readFileText(p) === null);
  const rawBlobs = cwd && needRead.length ? (() => { try { return git.readBlobs(cwd, head, needRead); } catch { return new Map(); } })() : new Map();

  const consumers = [];
  const seen = new Set();
  for (const idx of listenerIdxs) {
    if (consumers.length >= 4) break;
    const rawText = readFileText(idx.path) || rawBlobs.get(idx.path) || idx.text || '';
    const matching = tokens.filter((t) => rawText.includes(t.value));
    if (!matching.length) continue;

    const lines = linesOf(rawText);
    for (const m of idx.methods || []) {
      if (consumers.length >= 4) break;
      const above = lines.slice(Math.max(0, m.start - 7), m.start + 1).join('\n');
      const sigAndBody = lines.slice(Math.max(0, m.start - 1), Math.min(lines.length, m.end || m.start)).join('\n');
      const evMatch = EVENT_ENTRY_RE.exec(above);
      if (!evMatch) continue;
      const hits = matching.filter((t) => above.includes(t.value) || sigAndBody.includes(t.value));
      const hit = hits[0];
      if (!hit) continue;
      const sym = m.owner ? `${m.owner}.${m.name}` : m.name;
      const key = `${idx.path}\0${sym}\0${hit.value}`;
      if (seen.has(key)) continue;
      seen.add(key);
      consumers.push({ publisher:hits.length===1?hit.publisher:null,
        via: `@${evMatch[1]}`,
        topic_or_event: hit.value,
        path: idx.path,
        symbol: sym,
        line: m.start,
        tags: extractTags(lines, m.start, m.end),
      });
    }
  }
  return consumers;
}

function sliceMethodAtBase(baseRaw, symbol, approxLine) {
  const lines = linesOf(baseRaw);
  const name = shortMethod(symbol);
  if (!name) return '';
  const re = new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(`);
  let bestIdx = -1;
  let bestDist = Infinity;
  for (let i = 0; i < lines.length; i += 1) {
    if (!re.test(lines[i])) continue;
    const dist = Math.abs(i + 1 - (approxLine || 1));
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  if (bestIdx < 0) return '';
  const start = Math.max(0, bestIdx - 6);
  let depth = 0;
  let seenBrace = false;
  let end = Math.min(lines.length, bestIdx + 60);
  for (let i = bestIdx; i < Math.min(lines.length, bestIdx + 150); i += 1) {
    for (const ch of lines[i]) {
      if (ch === '{') {
        depth += 1;
        seenBrace = true;
      } else if (ch === '}') {
        depth -= 1;
      }
    }
    if (seenBrace && depth <= 0) {
      end = i + 1;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

function extractThrows(sliceText) {
  const out = new Set();
  for (const m of String(sliceText || '').matchAll(/\b(?:throw\s+new|raise)\s+([A-Z][A-Za-z0-9_]*)\b/g)) {
    out.add(m[1]);
  }
  return out;
}

function extractSinkKinds(sliceText) {
  const out = new Set();
  for (const { kind, re } of SINK_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(sliceText || '')) out.add(kind);
  }
  return out;
}

// F3: Differential base -> head flow invariant delta along changed nodes.
function computeFlowDelta({ chainNodes, readFileText, readBaseFile }) {
  const deltas = [];
  for (const node of chainNodes || []) {
    if (!node.changed) continue;
    const headRaw = readFileText(node.path);
    const baseRaw = readBaseFile(node.path);
    if (!headRaw || !baseRaw) continue;
    const headLines = linesOf(headRaw);
    const headSlice = headLines.slice(Math.max(0, (node.start || 1) - 7), Math.min(headLines.length, node.end || (node.start || 1) + 40)).join('\n');
    const baseSlice = sliceMethodAtBase(baseRaw, node.symbol, node.start);
    if (!baseSlice) continue;

    const baseTx = TX_RE.test(baseSlice);
    const headTx = TX_RE.test(headSlice);
    if (baseTx && !headTx) deltas.push(`tx removed on ${node.symbol}`);
    else if (!baseTx && headTx) deltas.push(`tx added on ${node.symbol}`);

    const baseAuth = AUTH_RE.test(baseSlice);
    const headAuth = AUTH_RE.test(headSlice);
    if (baseAuth && !headAuth) deltas.push(`auth removed on ${node.symbol}`);
    else if (!baseAuth && headAuth) deltas.push(`auth added on ${node.symbol}`);

    const baseSinks = extractSinkKinds(baseSlice);
    const headSinks = extractSinkKinds(headSlice);
    for (const k of headSinks) if (!baseSinks.has(k)) deltas.push(`sink added: ${k} on ${node.symbol}`);
    for (const k of baseSinks) if (!headSinks.has(k)) deltas.push(`sink removed: ${k} on ${node.symbol}`);

    const baseThrows = extractThrows(baseSlice);
    const headThrows = extractThrows(headSlice);
    for (const ex of headThrows) if (!baseThrows.has(ex)) deltas.push(`throws added: ${ex} on ${node.symbol}`);
    for (const ex of baseThrows) if (!headThrows.has(ex)) deltas.push(`throws removed: ${ex} on ${node.symbol}`);

    if (deltas.length >= 6) break;
  }
  return [...new Set(deltas)].slice(0, 6);
}

// F4: Compact 3-line hop contract summary for unchanged intermediate/entrypoint hops.
function extractHopSummary(rawText, start, end) {
  if (!rawText) return null;
  const all = linesOf(rawText);
  const sIdx = Math.max(0, (start || 1) - 1);
  const above = all.slice(Math.max(0, sIdx - 6), sIdx + 1).join('\n');
  const body = all.slice(sIdx, Math.min(all.length, Math.max(sIdx + 1, Math.min(end || sIdx + 40, sIdx + 120)))).join('\n');
  const combined = `${above}\n${body}`;

  const guards = [];
  for (const m of above.matchAll(/@(PreAuthorize|PostAuthorize|Secured|RolesAllowed|Valid|login_required|permission_required)\b/g)) {
    if (!guards.includes(`@${m[1]}`)) guards.push(`@${m[1]}`);
  }
  if (/\brequireNonNull\s*\(/.test(body) && guards.length < 3) guards.push('requireNonNull');
  if (/\bhasPermission\s*\(|\bcheckPermission\s*\(/.test(body) && guards.length < 3) guards.push('permissionCheck');
  if (/\bif\s*\([^)]*(?:==\s*null|is\s+None|!\s*\w)[^)]*\)\s*(?:return|throw)/.test(body) && guards.length < 3) guards.push('null/guard');

  const effects = [];
  if (TX_RE.test(combined)) effects.push('tx');
  for (const k of extractSinkKinds(body)) {
    if (effects.length < 3) effects.push(k);
  }

  const exit = [];
  if (/\breturn\s+(?:null|None)\b|Optional\.empty\s*\(/.test(body)) exit.push('returns_null');
  for (const ex of extractThrows(body)) {
    if (exit.length < 3) exit.push(`throws:${ex}`);
  }

  if (!guards.length && !effects.length && !exit.length) return null;
  return {
    guards: guards.slice(0, 3).join(', '),
    effects: effects.slice(0, 3).join(', '),
    exit: exit.slice(0, 3).join(', '),
  };
}

function buildFlowSpines({ cwd, base = null, head = 'HEAD', impact, callees = null, indexes = [], parsed = [], maxEntrypoints, semantic, analysis, maxHops: maxHopsArg, maxForwardHops: maxFwdArg } = {}) {
  const gaps=(impact?.coverage?.gaps||[]).filter(g=>g.reason==='CALLER_SCOPE_LIMIT');
  const finish=out=>require('./graph/program').finish(out,impact,head,gaps,indexes,semantic,analysis);
  const cap = Number.isInteger(maxEntrypoints) ? maxEntrypoints : envInt('ARW_FLOW_MAX_ENTRYPOINTS', 5);
  const maxHops = Number.isInteger(maxHopsArg) ? Math.max(1, Math.min(8, maxHopsArg)) : Math.max(1, Math.min(8, envInt('ARW_FLOW_MAX_HOPS', 5)));
  const maxForwardHops = Number.isInteger(maxFwdArg) ? Math.max(0, Math.min(5, maxFwdArg)) : Math.max(0, Math.min(5, envInt('ARW_FLOW_FORWARD_HOPS', 3)));
  if(cap<=0) gaps.push({reason:'ENTRYPOINT_LIMIT',limit:cap});
  if(!impact||impact.error) gaps.push({reason:'IMPACT_UNAVAILABLE'});
  if (cap <= 0 || !impact || impact.error || !Array.isArray(impact.changed) || !impact.changed.length) {
    return finish({ flows: [], witness_flows: [], entrypoints: 0, fanout_capped: false, fanout_mode: 'no_entrypoint', max_entrypoints: cap, global_guards: [] });
  }

  const changedFiles = new Set((parsed || []).filter((f) => f && f.path).map((f) => f.path));
  const changedNodes = impact.changed.filter((c) => c && c.path && !isTestPath(c.path));
  if (!changedNodes.length) {
    return finish({ flows: [], witness_flows: [], entrypoints: 0, fanout_capped: false, fanout_mode: 'no_entrypoint', max_entrypoints: cap, global_guards: [] });
  }

  const byPath = buildDeclLookup(indexes);
  const hierarchy = buildTypeHierarchy(indexes);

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

  // Compiler-resolved callers beyond the impact horizon are followed only
  // when their target is reached by the bounded multi-source traversal.
  const semanticSites=new Map(), declarations=new Map();
  const siteKey=(file,line,name)=>JSON.stringify([file,line,name]);
  for(const f of analysis?.facts||[]) {
    if(f.kind!=='DECLARATION'||f.symbol||f.resolution!=='RESOLVED') continue;
    const name=f.method.split('(')[0].split('#').at(-1);
    const matches=(byPath.get(f.file)||[]).filter(m=>m.name===name&&m.start>=f.line&&m.start<=f.end);
    if(matches.length===1) declarations.set(f.method,{...matches[0],path:f.file});
  }
  for(const f of analysis?.facts||[]) {
    if(f.kind!=='CALL'||f.resolution!=='RESOLVED'||isTestPath(f.file)) continue;
    const to=declarations.get(f.target),from=declarations.get(f.method);
    if(!to||!from) continue;
    pushRev(semanticSites,siteKey(f.file,f.line,f.operation),to);
    const key=to.path+'\0'+to.symbol;
    if(!(revByTarget.get(key)||[]).some(e=>e.from.path===f.file&&e.from.line===f.line))
      pushRev(revByTarget,key,{from:{path:f.file,line:f.line,symbol:from.symbol},to,confidence:'ast'});
  }
  const candidatePaths = new Set();
  for (const c of changedNodes) candidatePaths.add(c.path);
  for (const list of revByTarget.values()) {
    for (const e of list) {
      if(e.to.start&&e.to.name) continue; // Expanded javac sites are read on demand.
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
      if (!/^[a-f0-9]{40,64}$/.test(head) && fs.existsSync(abs)) {
        try {
          const txt = fs.readFileSync(abs, 'utf8');
          fileCache.set(rel, txt);
          return txt;
        } catch {
          /* ignore */
        }
      }
      if (head) {
        try {
          const txt = git.showFile(cwd, head, rel);
          if (txt != null) {
            fileCache.set(rel, txt);
            return txt;
          }
        } catch {
          /* ignore */
        }
      }
    }
    fileCache.set(rel, null);
    return null;
  };

  const baseCache = new Map();
  let baseLoaded = false;
  const readBaseFile = (rel) => {
    if (!rel || !cwd || !base) return null;
    if (!baseLoaded) {
      baseLoaded = true;
      try {
        const blobs = git.readBlobs(cwd, base, [...changedFiles]);
        for (const [k, v] of blobs.entries()) baseCache.set(k, v);
      } catch {
        /* ignore */
      }
    }
    if (baseCache.has(rel)) return baseCache.get(rel);
    return null;
  };

  // Reverse BFS (<= ARW_FLOW_MAX_HOPS, default 5) from each changed declaration back to entrypoints.
  // Uses impact.edges first and falls back to bounded DI/index caller lookup when impact has no edge or depth >= 3.
  const inverted = graphIndex.buildInvertedIndex(indexes);
  const prioritizedSeeds = [...changedNodes].sort((a, b) => {
    const aMulti = !a.kind && a.lines && (a.lines[1] > a.lines[0]) ? 0 : 1;
    const bMulti = !b.kind && b.lines && (b.lines[1] > b.lines[0]) ? 0 : 1;
    if (aMulti !== bMulti) return aMulti - bMulti;
    const aSpan = a.lines ? Math.max(0, (a.lines[1] || 0) - (a.lines[0] || 0)) : 0;
    const bSpan = b.lines ? Math.max(0, (b.lines[1] || 0) - (b.lines[0] || 0)) : 0;
    return bSpan - aSpan;
  });
  const maxBfsSeeds = Math.max(1, Number(process.env.ARW_FLOW_MAX_SEEDS || 25));
  const bfsSeeds = prioritizedSeeds.length > maxBfsSeeds ? prioritizedSeeds.slice(0, maxBfsSeeds) : prioritizedSeeds;
  const maxBfsVisits = Math.max(20, Number(process.env.ARW_FLOW_MAX_VISITS || 300));
  let totalBfsVisits = 0;
  let bfsBudgetTruncated = prioritizedSeeds.length > maxBfsSeeds;
  const chainsByEntry = new Map();
  const reverseMemo = new Map();
  // One multi-source BFS visits every seed before spending budget on a second hop.
  const queue=bfsSeeds.map(ch=>{
    const start = (ch.lines && ch.lines[0]) || 1;
    const end = (ch.lines && ch.lines[1]) || start;
    const startNode = { path: ch.path, symbol: ch.symbol, line: start, start, end, changed: true };
    return { ch, node: startNode, pathNodes: [startNode], visited: new Set([`${ch.path}\0${ch.symbol}`]), depth: 0 };
  });
  let seedsScanned=0;
  while (queue.length) {
      if (totalBfsVisits >= maxBfsVisits) {
        bfsBudgetTruncated = true;
        gaps.push({reason:'VISIT_LIMIT',visits:totalBfsVisits,remaining:queue.length});
        break;
      }
      totalBfsVisits += 1;
      const cur = queue.shift(), ch=cur.ch;
      if(!cur.depth) seedsScanned++;
      const raw = readFileText(cur.node.path);
      const entry = detectEntrypoint(cur.node.path, raw, cur.node.start, cur.node.end, {
        symbol: cur.node.symbol,
        owner: ownerOfSymbol(cur.node.symbol),
        name: shortMethod(cur.node.symbol),
      });
      if (entry) {
        const entryKey = `${cur.node.path}\0${cur.node.symbol}\0${cur.node.start}`;
        if (!chainsByEntry.has(entryKey)) {
          chainsByEntry.set(entryKey, {
            entrypoint: { ...entry, path: cur.node.path, symbol: cur.node.symbol, line: cur.node.start, start: cur.node.start, end: cur.node.end },
            chains: [],
          });
        }
        chainsByEntry.get(entryKey).chains.push([...cur.pathNodes].reverse());
        continue;
      }
      if (cur.depth >= maxHops) {
        gaps.push({reason:'DEPTH_LIMIT',direction:'upstream',seed:ch.symbol,at:cur.node.symbol,depth:cur.depth});
        continue;
      }

      const exactEdges = revByTarget.get(`${cur.node.path}\0${cur.node.symbol}`) || [];
      const fallbackEdges = exactEdges.length ? exactEdges : (revByShort.get(`${cur.node.path}\0${shortMethod(cur.node.symbol)}`) || []);
      const nextCandidates = [];
      for (const e of fallbackEdges) {
        if(e.to.start&&e.to.start!==cur.node.start) continue;
        const callerSym = e.from.symbol || '(top level)';
        const [rs, re] = resolveRange(byPath, e.from.path, callerSym, e.from.line);
        nextCandidates.push({ path: e.from.path, symbol: callerSym, line: e.from.line || rs, start: rs, end: re, boundStart:e.to.start, via: e.confidence });
      }
      if (!nextCandidates.length || (cur.depth >= 3 && !nextCandidates.some(c=>c.via==='ast'))) {
        const memoKey=JSON.stringify([cur.node.path,cur.node.symbol,cur.node.start]);
        if(!reverseMemo.has(memoKey)) reverseMemo.set(memoKey,findReverseCallersInIndexes(cur.node,indexes,hierarchy,{maxInterfaces:6,maxCallers:8,inverted,gaps}));
        const idxCallers=reverseMemo.get(memoKey);
        for (const ic of idxCallers) {
          if (!nextCandidates.some((c) => c.path === ic.path && c.symbol === ic.symbol && c.line === ic.line)) {
            nextCandidates.push(ic);
          }
        }
      }

      if (!nextCandidates.length) gaps.push({reason:'NO_ENTRYPOINT_IN_SCOPE',seed:ch.symbol,at:cur.node.symbol});
      for (const cand of nextCandidates) {
        const targets=semanticSites.get(siteKey(cand.path,cand.line,shortMethod(cur.node.symbol)));
        if(targets&&!['ast-dispatch','di-interface','interface'].includes(cand.via)&&!targets.some(t=>t.path===cur.node.path&&t.start===cur.node.start)) continue;
        const overloads=(byPath.get(cur.node.path)||[]).filter(m=>m.symbol===cur.node.symbol);
        if(overloads.length>1&&!cand.boundStart&&(!targets||!targets.some(t=>t.path===cur.node.path&&t.start===cur.node.start))) {
          gaps.push({reason:'AMBIGUOUS_DISPATCH',seed:ch.symbol,at:cur.node.symbol});
          continue;
        }
        const callerKey = `${cand.path}\0${cand.symbol}`;
        if (cur.visited.has(callerKey)) continue;
        const isChanged = changedNodes.some((x) => x.path === cand.path && x.symbol === cand.symbol);
        const nextNode = {
          path: cand.path,
          symbol: cand.symbol,
          line: cand.line,
          start: cand.start,
          end: cand.end,
          changed: isChanged,
          via: cand.via,
        };
        const nextVisited = new Set(cur.visited);
        nextVisited.add(callerKey);
        queue.push({ ch, node: nextNode, pathNodes: [...cur.pathNodes, nextNode], visited: nextVisited, depth: cur.depth + 1 });
      }
  }

  const globalGuards = extractGlobalGuards(indexes, readFileText);
  const truncNote = bfsBudgetTruncated
    ? ` Flow seed scan capped at ${seedsScanned}/${prioritizedSeeds.length} declarations (${totalBfsVisits}/${maxBfsVisits} BFS visits).`
    : '';
  const totalEntrypoints = chainsByEntry.size;
  if (!totalEntrypoints) {
    const out = {
      flows: [],
      witness_flows: [],
      entrypoints: 0,
      fanout_capped: false,
      fanout_mode: 'no_entrypoint',
      max_entrypoints: cap,
      seeds_total: prioritizedSeeds.length,
      seeds_scanned: seedsScanned,
      bfs_visits: totalBfsVisits,
      ...(bfsBudgetTruncated ? { seeds_truncated: true } : {}),
      global_guards: globalGuards,
      note: `No static HTTP/event/scheduled entrypoint reached within ${maxHops} hops (may be internal, CLI, or behind dynamic DI/router).${truncNote}`,
    };
    return finish(out);
  }

  // Precompute shared entity siblings once per PR (O(indexes) single pass).
  const sharedEntitySiblings = computeEntitySiblings({ parsed, indexes, readFileText, changedFiles });

  const buildFlowObject = (group, id, extra = {}) => {
    const primaryChain = [...group.chains].sort((a, b) => b.length - a.length)[0];
    const seenNode = new Set();
    const mergedChain = [];
    for (const ch of [primaryChain, ...group.chains]) {
      for (const n of ch) {
        const k = `${n.path}\0${n.symbol}\0${n.start}`;
        if (seenNode.has(k)) continue;
        seenNode.add(k);
        const raw = readFileText(n.path);
        const tags = raw ? extractTags(linesOf(raw), n.start, n.end) : [];
        const summary = !n.changed && raw ? extractHopSummary(raw, n.start, n.end) : null;
        mergedChain.push({
          path: n.path,
          symbol: n.symbol,
          line: n.line,
          start: n.start,
          end: n.end,
          changed: Boolean(n.changed),
          ...(n.via ? { via: n.via } : {}),
          tags,
          ...(summary ? { summary } : {}),
        });
      }
    }

    const entry = group.entrypoint;
    const entryRaw = readFileText(entry.path);
    const entryTags = entryRaw ? extractTags(linesOf(entryRaw), entry.start, entry.end) : [];
    const entryMeta = { kind: entry.kind, label: entry.label, routes: entry.routes, path: entry.path, symbol: entry.symbol, line: entry.line, tags: entryTags };
    const factsByNode=new Map(mergedChain.map(n=>[JSON.stringify([n.path,n.symbol,n.start]),n]));
    const seenPaths=new Set();
    const paths=[primaryChain,...group.chains].filter(chain=>{
      const key=JSON.stringify(chain.map(n=>[n.path,n.symbol,n.line,n.via]));
      if(seenPaths.has(key)) return false;
      seenPaths.add(key);
      return true;
    }).map(chain=>({nodes:chain.map(n=>({...factsByNode.get(JSON.stringify([n.path,n.symbol,n.start])),...n}))}));
    for(const path of paths) path.sinks = collectForwardSinks({
      chainNodes: path.nodes, gaps,
      callees,
      indexes,
      hierarchy,
      readFileText,
      parsed,
      entrypoint: entryMeta,
      maxForwardHops,
    });
    const sinkMap=new Map();
    for(const sink of paths.flatMap(p=>p.sinks)) {
      const key=JSON.stringify([sink.path,sink.line,sink.kind,sink.via_symbol]);
      // Only propagate a group-level suppression when every route is guarded.
      if(!sinkMap.has(key)||!sink.outbox_guarded) sinkMap.set(key,sink);
    }
    const sinks=[...sinkMap.values()];
    const chainFileSet = new Set(mergedChain.map((n) => n.path));
    const siblings = collectSiblingEntrypoints(entry.path, entryRaw, byPath.get(entry.path) || [], entry.symbol, revByTarget, chainFileSet, readFileText, byPath);
    const entitySiblings = sharedEntitySiblings.filter((s) => s.path !== entry.path && !chainFileSet.has(s.path));
    const asyncConsumers = stitchAsyncConsumers({ chainNodes: mergedChain, indexes, readFileText, cwd, head });
    if(asyncConsumers.length===4) gaps.push({reason:'ASYNC_LIMIT',seed:entry.symbol,limit:4});
    const delta = computeFlowDelta({ chainNodes: mergedChain, readFileText, readBaseFile });
    const downstreamRepos = collectDownstreamRepos(impact, mergedChain, entry);

    const changedInFlow = [...new Set(mergedChain.filter((n) => changedFiles.has(n.path) || n.changed).map((n) => n.path))];
    const candidateFiles = [
      entry.path,
      ...mergedChain.map((n) => n.path),
      ...sinks.map((s) => s.path).filter(Boolean),
      ...asyncConsumers.map((c) => c.path).filter(Boolean),
    ];
    const existingFiles = [...new Set(candidateFiles)].filter((rel) => readFileText(rel) !== null);
    const crossesOutsideDiff = Boolean(
      !changedFiles.has(entry.path) ||
      sinks.some((s) => s.path && !changedFiles.has(s.path)) ||
      asyncConsumers.some((c) => c.path && !changedFiles.has(c.path)),
    );

    const flowObj = {
      id,
      ...extra,
      entrypoint: entryMeta,
      paths, chain: paths[0].nodes,
      sinks,
      siblings,
      entity_siblings: entitySiblings,
      async_consumers: asyncConsumers,
      downstream_repos: downstreamRepos,
      delta,
      changed_files: changedInFlow,
      files: existingFiles,
      crosses_outside_diff: crossesOutsideDiff,
    };
    flowObj.global_guards = guardsMatchingFlow(globalGuards, flowObj);
    return flowObj;
  };

  if (totalEntrypoints > cap) {
    // Score candidate groups cheaply and materialize only Top-2 highest-risk witness flows.
    const scored = [];
    for (const group of chainsByEntry.values()) {
      const ep = group.entrypoint;
      const epRaw = readFileText(ep.path);
      const epTags = epRaw ? extractTags(linesOf(epRaw), ep.start, ep.end) : [];
      const chain0 = group.chains[0] || [];
      let score = 0;
      if (epTags.includes('auth')) score += 3;
      if (epTags.includes('tx')) score += 3;
      if (RISKY_PATH_RE.test(`${ep.label} ${ep.path}`)) score += 2;
      if (chain0.length <= 2) score += 1;
      for (const n of chain0) {
        const nr = readFileText(n.path);
        const nt = nr ? extractTags(linesOf(nr), n.start, n.end) : [];
        if (nt.includes('auth')) score += 2;
        if (nt.includes('tx')) score += 2;
        if (nr && /(?:Repository|Dao|Outbox|KafkaTemplate)\b/.test(nr)) score += 2;
      }
      scored.push({ group, score, key: `${ep.path}\0${ep.symbol}` });
    }
    scored.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
    const witnessFlows = scored.slice(0, 2).map((s, idx) => buildFlowObject(s.group, `WITNESS-${idx + 1}`, { witness: true, witness_of: totalEntrypoints }));

    const out = {
      flows: [],
      witness_flows: witnessFlows,
      entrypoints: totalEntrypoints,
      fanout_capped: true,
      fanout_mode: 'contract_with_witness',
      max_entrypoints: cap,
      seeds_total: prioritizedSeeds.length,
      seeds_scanned: seedsScanned,
      bfs_visits: totalBfsVisits,
      ...(bfsBudgetTruncated ? { seeds_truncated: true } : {}),
      global_guards: globalGuards,
      note: `Flow expansion capped: changed declarations fan out to ${totalEntrypoints} entrypoints (limit ARW_FLOW_MAX_ENTRYPOINTS=${cap}); kept top ${witnessFlows.length} highest-risk witness flow(s) and review remaining callers via impact checks.${truncNote}`,
    };
    return finish(out);
  }

  const flows = [];
  let idx = 0;
  for (const group of chainsByEntry.values()) {
    idx += 1;
    flows.push(buildFlowObject(group, `FLOW-${idx}`));
  }

  const out = {
    flows,
    witness_flows: [],
    entrypoints: totalEntrypoints,
    fanout_capped: false,
    fanout_mode: 'full',
    max_entrypoints: cap,
    seeds_total: prioritizedSeeds.length,
    seeds_scanned: seedsScanned,
    bfs_visits: totalBfsVisits,
    ...(bfsBudgetTruncated ? { seeds_truncated: true } : {}),
    global_guards: globalGuards,
    ...(truncNote ? { note: truncNote.trim() } : {}),
  };
  return finish(out);
}

function formatHopSummary(n) {
  if (!n || !n.summary) return '';
  const parts = [];
  if (n.summary.guards) parts.push(`guards[${n.summary.guards}]`);
  if (n.summary.effects) parts.push(`effects[${n.summary.effects}]`);
  if (n.summary.exit) parts.push(`exit[${n.summary.exit}]`);
  return parts.length ? `${n.symbol}: ${parts.join(' ')}` : '';
}

function renderFlowSpines(flowData, maxChars = 3500) {
  if (!flowData) return '';
  const list = flowData.fanout_capped
    ? (Array.isArray(flowData.witness_flows) ? flowData.witness_flows : [])
    : (Array.isArray(flowData.flows) ? flowData.flows : []);

  const limits=flowData.coverage?.gaps?.length?'Flow coverage PARTIAL · '+[...new Set(flowData.coverage.gaps.map(g=>g.reason))].join(', '):'';
  if (!list.length) {
    if(limits) return '\n'+limits+'\n'+(flowData.note||'')+'\n';
    if (flowData.fanout_capped && flowData.note) {
      return `\n## Execution flow spines (entry -> changed -> sink)\n${flowData.note}\n`;
    }
    return '';
  }

  const out = ['', '## Execution flow spines (entry -> changed -> sink)'];
  if(limits) out.push(limits);
  if (flowData.fanout_capped && flowData.note) out.push(flowData.note);
  for (const flow of list) {
    const ep = flow.entrypoint;
    const epTags = ep.tags && ep.tags.length ? ` [${ep.tags.join(',')}]` : '';
    const steps = require('./graph/program').steps(flow,(n) => {
      const tags = n.tags && n.tags.length ? ` [${n.tags.join(',')}]` : '';
      const chTag = n.changed ? ' [CHANGED]' : '';
      return `${n.symbol} (${n.path}:${n.line})${tags}${chTag}`;
    });
    out.push(`${flow.id} [${ep.label}]${epTags}${flow.crosses_outside_diff ? ' [crosses diff boundary]' : ''}: ${steps}`);
    if (flow.global_guards && flow.global_guards.length) {
      out.push(`  Global guards: ${flow.global_guards.map((g) => `${g.framework}:${g.kind}${g.route_prefix ? `(${g.route_prefix})` : ''} (${g.path}:${g.line})`).join('; ')}`);
    }
    if (flow.delta && flow.delta.length) {
      out.push(`  Delta (base -> head): ${flow.delta.join('; ')}`);
    }
    const hopContracts = require('./graph/program').chains(flow).flat().map(formatHopSummary).filter(Boolean);
    if (hopContracts.length) {
      out.push(`  Hop contracts: ${hopContracts.join(' | ').slice(0, 360)}`);
    }
    if (flow.sinks && flow.sinks.length) {
      out.push(`  Sinks: ${flow.sinks.map((s) => `${s.kind}${s.in_tx ? '[in-tx]' : ''}${s.depth ? `@hop${s.depth}` : ''}: ${s.symbol}${s.path ? ` (${s.path}${s.line ? `:${s.line}` : ''})` : ''}`).join('; ')}`);
    }
    if (flow.async_consumers && flow.async_consumers.length) {
      out.push(`  Async consumers: ${flow.async_consumers.map((c) => `${c.via}(${c.topic_or_event}) -> ${c.symbol} (${c.path}:${c.line})`).join('; ')}`);
    }
    if (flow.downstream_repos && flow.downstream_repos.length) {
      out.push(`  Downstream repos: ${flow.downstream_repos.map((r) => `${r.repo} (${r.caller_symbol} -> ${r.target_symbol})`).join('; ')}`);
    }
    if (flow.siblings && flow.siblings.length) {
      out.push(`  Sibling entrypoints: ${flow.siblings.map((s) => `${s.label} (${s.symbol} @ ${s.path}:${s.line})`).join('; ')}`);
    }
    if (flow.entity_siblings && flow.entity_siblings.length) {
      out.push(`  Entity siblings: ${flow.entity_siblings.map((s) => `${s.entity}: ${s.label} (${s.symbol} @ ${s.path}:${s.line})`).join('; ')}`);
    }
  }
  const text = `${out.join('\n')}\n`;
  if (text.length <= maxChars) return text;
  const note = `\n... (flow spines truncated to ${maxChars} chars)`;
  const cut = text.slice(0, Math.max(0, maxChars - note.length));
  const nl = cut.lastIndexOf('\n');
  return `${nl > 0 ? cut.slice(0, nl) : cut}${note}\n`;
}

module.exports = {
  detectEntrypoint,
  buildFlowSpines,
  renderFlowSpines,
  isTestPath,
  extractHopSummary,
  extractGlobalGuards,
  detectFlowInvariants,
  buildTypeHierarchy,
  findReverseCallersInIndexes,
  collectForwardSinks,
};
