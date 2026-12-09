'use strict';
// Code Graph v3 indexing primitives (Stage G1):
//   - Inverted identifier index for O(1) caller candidate lookup (avoids O(N) repo scans)
//   - Transitive type hierarchy closure + concrete non-test subtypes
//   - Method & interface return-type table for chained/factory/DI receiver resolution
//   - Lightweight typed graph v3 summary (calls, implements, injects, entity_rw, async_topic)
// Pure leaf module: zero third-party dependencies, no side effects.

const MODIFIERS = new Set([
  'public', 'private', 'protected', 'static', 'final', 'abstract', 'default',
  'synchronized', 'native', 'strictfp', 'transient', 'volatile', 'override',
  'async', 'suspend', 'inline', 'operator', 'infix', 'tailrec', 'open',
]);
const NON_TYPES = new Set([
  'void', 'return', 'new', 'throw', 'else', 'if', 'for', 'while', 'switch',
  'case', 'catch', 'class', 'interface', 'enum', 'record', 'extends', 'implements',
  'throws', 'import', 'package', 'var', 'val', 'let', 'const', 'def', 'fn', 'func', 'fun',
]);
const WRAPPER_TYPES = new Set(['Optional', 'CompletableFuture', 'Future', 'Mono', 'Flux', 'Supplier', 'Provider']);
const COMMON_GETTERS = new Set(['get', 'set', 'add', 'put', 'run', 'call', 'apply', 'build', 'of', 'create', 'find', 'read', 'list', 'stream', 'value', 'size', 'name', 'id', 'type', 'toString']);
const TEST_PATH_RE = /(^|\/)(test|tests|__tests__|spec|testsuite)\/|Tests?\.(java|kt|swift)$|(^|\/)test_[^/]*\.py$|_test\.(py|go|rs)$|\.(test|spec)\.[jt]sx?$/;

// Memoize per `indexes` array instance so analyzeImpact -> buildFlowSpines never rebuilds maps twice.
const invertedCache = new WeakMap();
const hierarchyCache = new WeakMap();
const returnTypeCache = new WeakMap();

function buildInvertedIndex(indexes) {
  if (Array.isArray(indexes) && invertedCache.has(indexes)) return invertedCache.get(indexes);
  const byPath = new Map();
  const inverted = new Map();
  for (const idx of indexes || []) {
    if (!idx) continue;
    if (idx.path) byPath.set(idx.path, idx);
    if (typeof idx._tokensText === 'string') {
      const s = idx._tokensText;
      let start = 0;
      const n = s.length;
      for (let i = 0; i <= n; i += 1) {
        if (i === n || s.charCodeAt(i) === 32) {
          if (i > start) {
            const tok = s.slice(start, i);
            let list = inverted.get(tok);
            if (!list) { list = []; inverted.set(tok, list); }
            list.push(idx);
          }
          start = i + 1;
        }
      }
      continue;
    }
    if (Array.isArray(idx._tokens)) {
      for (const tok of idx._tokens) {
        let list = inverted.get(tok);
        if (!list) {
          list = [];
          inverted.set(tok, list);
        }
        list.push(idx);
      }
      continue;
    }
    const text = idx.text;
    if (!text) continue;
    const seen = new Set();
    const re = /[A-Za-z_$][\w$]{2,}/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      const tok = m[0];
      if (seen.has(tok)) continue;
      seen.add(tok);
      let list = inverted.get(tok);
      if (!list) {
        list = [];
        inverted.set(tok, list);
      }
      list.push(idx);
    }
  }
  const { STOP_TOKENS } = require('../repo-brain');
  const lookup = (name) => (!name || name.length < 3 || STOP_TOKENS.has(name) ? (indexes || []) : (inverted.get(name) || []));
  const res = { inverted, byPath, lookup, prefetch: () => {} };
  if (Array.isArray(indexes)) invertedCache.set(indexes, res);
  return res;
}

function buildHierarchyMaps(indexes) {
  if (Array.isArray(indexes) && hierarchyCache.has(indexes)) return hierarchyCache.get(indexes);
  const supers = new Map();
  const concreteSubtypes = new Map();
  for (const idx of indexes || []) {
    const isTest = TEST_PATH_RE.test(idx.path || '');
    for (const t of idx.types || []) {
      if (!supers.has(t.name)) supers.set(t.name, new Set());
      const supSet = supers.get(t.name);
      for (const s of t.supers || []) {
        supSet.add(s);
        if (!isTest && t.kind !== 'interface' && !/(?:Mock|Stub|Fake|Test)$/i.test(t.name)) {
          if (!concreteSubtypes.has(s)) concreteSubtypes.set(s, new Set());
          concreteSubtypes.get(s).add(t.name);
        }
      }
    }
  }
  const cache = new Map();
  const ancestorsOf = (typeName) => {
    if (!typeName) return new Set();
    if (cache.has(typeName)) return cache.get(typeName);
    const out = new Set();
    const stack = [...(supers.get(typeName) || [])];
    while (stack.length) {
      const s = stack.pop();
      if (out.has(s) || s === typeName) continue;
      out.add(s);
      for (const next of supers.get(s) || []) stack.push(next);
    }
    cache.set(typeName, out);
    return out;
  };
  const res = { supers, ancestorsOf, concreteSubtypes };
  if (Array.isArray(indexes)) hierarchyCache.set(indexes, res);
  return res;
}

function parseTypeToken(rawType) {
  if (!rawType) return [];
  const trimmed = String(rawType).trim().replace(/\[\s*\]/g, '');
  const gen = /^([A-Za-z_$][\w$.]*)\s*<\s*([^<>]+)\s*>$/.exec(trimmed);
  if (gen) {
    const outer = gen[1].split('.').pop();
    const inner = gen[2].trim().split(/[,\s]+/)[0].split('.').pop();
    const res = [];
    if (/^[A-Z][\w$]*$/.test(outer) && !NON_TYPES.has(outer)) res.push(outer);
    if (WRAPPER_TYPES.has(outer) && /^[A-Z][\w$]*$/.test(inner) && !NON_TYPES.has(inner)) res.push(inner);
    return res;
  }
  const simple = trimmed.split('.').pop();
  if (/^[A-Z][\w$]*$/.test(simple) && !NON_TYPES.has(simple) && !MODIFIERS.has(simple)) return [simple];
  return [];
}

function buildMethodReturnTypes(indexes) {
  if (Array.isArray(indexes) && returnTypeCache.has(indexes)) return returnTypeCache.get(indexes);
  const byKey = new Map();
  const byMethod = new Map();
  const addRet = (owner, method, retType) => {
    if (!method || !retType) return;
    if (owner) {
      const k = `${owner}.${method}`;
      let s = byKey.get(k);
      if (!s) { s = new Set(); byKey.set(k, s); }
      s.add(retType);
    }
    let ms = byMethod.get(method);
    if (!ms) { ms = new Set(); byMethod.set(method, ms); }
    ms.add(retType);
  };

  // Single compiled regexes instead of per-method RegExp compilation.
  const javaBodyDeclRe = /(?:^|[\n;{])\s*(?:@\w+(?:\([^)]*\))?\s*)*(?:(?:public|protected|private|static|final|abstract|default|synchronized|native|strictfp)\s+)*(?:<[^<>\n]+>\s+)?([A-Z][\w$.]*(?:\s*<[^<>\n]+>)?(?:\s*\[\s*\])*)\s+([a-z_$][\w$]*)\s*\(/g;
  const javaIfaceSigRe = /(?:^|[;{}])\s*(?:@\w+(?:\([^)]*\))?\s*)*(?:(?:public|protected|private|default|abstract|static)\s+)*(?:<[^<>\n]+>\s+)?([A-Z][\w$.]*(?:\s*<[^<>\n]+>)?(?:\s*\[\s*\])*)\s+([a-z_$][\w$]*)\s*\([^()]*\)\s*(?:throws\s+[\w\s,.$]+)?\s*;/g;
  const tsRetRe = /(?:function\s+|(?:public|private|protected|async|static|\s)*)([a-z_$][\w$]*)\s*\([^()]*\)\s*:\s*([A-Z][\w$]*)/g;
  const pyRetRe = /def\s+([a-z_]\w*)\s*\([^()]*\)\s*->\s*([A-Z]\w*)/g;

  for (const idx of indexes || []) {
    if (!idx) continue;
    if (Array.isArray(idx.return_types)) {
      for (const [owner, method, rt] of idx.return_types) addRet(owner || null, method, rt);
      continue;
    }
    if (!idx.text) continue;
    const types = idx.types || [];
    if (!types.length && !(idx.methods || []).length) continue;

    // Build newline offsets lazily only when we find a match.
    let nl = null;
    const lineOfOffset = (pos) => {
      if (!nl) {
        nl = [0];
        for (let i = idx.text.indexOf('\n'); i >= 0; i = idx.text.indexOf('\n', i + 1)) nl.push(i + 1);
      }
      let lo = 0;
      let hi = nl.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (nl[mid] <= pos) lo = mid;
        else hi = mid - 1;
      }
      return lo + 1;
    };
    const ownerAt = (line) => {
      let best = null;
      for (const t of types) {
        if (t.start <= line && line <= t.end && (!best || t.start > best.start)) best = t;
      }
      return best ? best.name : null;
    };

    if (idx.lang === 'java' || idx.lang === 'kotlin') {
      const hasIface = types.some((t) => t.kind === 'interface');
      const re = hasIface ? javaIfaceSigRe : javaBodyDeclRe;
      re.lastIndex = 0;
      let hm;
      while ((hm = re.exec(idx.text)) !== null) {
        const mname = hm[2];
        if (!mname || NON_TYPES.has(mname) || MODIFIERS.has(mname)) continue;
        const owner = types.length === 1 ? types[0].name : ownerAt(lineOfOffset(hm.index + hm[0].length - 1));
        for (const rt of parseTypeToken(hm[1])) addRet(owner, mname, rt);
      }
      if (hasIface && (idx.methods || []).length) {
        javaBodyDeclRe.lastIndex = 0;
        let bm;
        while ((bm = javaBodyDeclRe.exec(idx.text)) !== null) {
          const mname = bm[2];
          if (!mname || NON_TYPES.has(mname) || MODIFIERS.has(mname)) continue;
          const owner = types.length === 1 ? types[0].name : ownerAt(lineOfOffset(bm.index + bm[0].length - 1));
          for (const rt of parseTypeToken(bm[1])) addRet(owner, mname, rt);
        }
      }
    } else if (idx.lang === 'typescript' || idx.lang === 'python') {
      const re = idx.lang === 'typescript' ? tsRetRe : pyRetRe;
      re.lastIndex = 0;
      let hm;
      while ((hm = re.exec(idx.text)) !== null) {
        const owner = types.length === 1 ? types[0].name : ownerAt(lineOfOffset(hm.index));
        for (const rt of parseTypeToken(hm[2])) addRet(owner, hm[1], rt);
      }
    }
  }
  const res = { byKey, byMethod };
  if (Array.isArray(indexes)) returnTypeCache.set(indexes, res);
  return res;
}

function lookupMethodReturn(recvTypeSet, method, returnTypes, hierarchyMaps) {
  if (!method || !returnTypes) return null;
  const out = new Set();
  if (recvTypeSet && recvTypeSet.size) {
    for (const rt of recvTypeSet) {
      const direct = returnTypes.byKey.get(`${rt}.${method}`);
      if (direct) for (const x of direct) out.add(x);
      if (hierarchyMaps) {
        for (const anc of hierarchyMaps.ancestorsOf(rt)) {
          const inherited = returnTypes.byKey.get(`${anc}.${method}`);
          if (inherited) for (const x of inherited) out.add(x);
        }
      }
    }
  }
  return out.size ? out : null;
}

function resolveChainedReceiver(idx, prev, returnTypes, hierarchyMaps, enclosingOwner = null) {
  if (!prev) return null;

  // 1. DI / service-locator class literal: session.getProvider(UserProvider.class). or ctx.getBean(Foo.class).
  const loc = /(?:getProvider|getBean|getService|getComponent|getInstance|findBean)\s*\(\s*([A-Z][\w$]*)\.class(?:\s*,[^()]*)?\s*\)\s*\.\s*$/.exec(prev);
  if (loc) return new Set([loc[1]]);

  if (!returnTypes) return null;

  const resolveVar = (name) => {
    if (!name) return null;
    if (name === 'this' || name === 'super' || name === 'self') return enclosingOwner ? new Set([enclosingOwner]) : null;
    if (/^[A-Z]/.test(name)) return new Set([name]);
    return idx.vars && idx.vars.get(name) ? idx.vars.get(name) : null;
  };

  // 2. Two-hop chained call: varName.m1(...).m2(...).
  const twoHop = /([A-Za-z_$][\w$]*)\s*\.\s*([a-z_$][\w$]*)\s*\([^()]*\)\s*\.\s*([a-z_$][\w$]*)\s*\([^()]*\)\s*\.\s*$/.exec(prev);
  if (twoHop) {
    const t0 = resolveVar(twoHop[1]);
    const t1 = lookupMethodReturn(t0, twoHop[2], returnTypes, hierarchyMaps);
    const t2 = lookupMethodReturn(t1, twoHop[3], returnTypes, hierarchyMaps);
    if (t2 && t2.size) return t2;
  }

  // 3. One-hop typed variable + chained getter: session.users(). or this.users().
  const oneHop = /([A-Za-z_$][\w$]*)\s*\.\s*([a-z_$][\w$]*)\s*\([^()]*\)\s*\.\s*$/.exec(prev);
  if (oneHop) {
    const t0 = resolveVar(oneHop[1]);
    const t1 = lookupMethodReturn(t0, oneHop[2], returnTypes, hierarchyMaps);
    if (t1 && t1.size) return t1;
  }

  // 4. Bare local/inherited chained call: users(). (inside owner hierarchy) or unique factory getter
  const bare = /(?:^|[^\w$.])([a-z_$][\w$]*)\s*\([^()]*\)\s*\.\s*$/.exec(prev);
  if (bare) {
    const method = bare[1];
    if (enclosingOwner) {
      const t1 = lookupMethodReturn(new Set([enclosingOwner]), method, returnTypes, hierarchyMaps);
      if (t1 && t1.size) return t1;
    }
    if (method.length >= 4 && !COMMON_GETTERS.has(method)) {
      const uniq = returnTypes.byMethod.get(method);
      if (uniq && uniq.size >= 1 && uniq.size <= 2) return new Set(uniq);
    }
  }

  return null;
}

function buildTypedGraph(impact, flowData) {
  const MAX_NODES = 200;
  const MAX_EDGES = 350;
  const nodeMap = new Map();
  const edgeSet = new Set();
  const edges = [];

  const ensureNode = (id, props) => {
    if (!id) return null;
    if (!nodeMap.has(id)) {
      if (nodeMap.size >= MAX_NODES) return null;
      nodeMap.set(id, { id, ...props });
    } else if (props && props.changed) {
      nodeMap.get(id).changed = true;
    }
    return nodeMap.get(id);
  };

  const addEdge = (from, to, kind, meta = {}) => {
    if (!from || !to || edges.length >= MAX_EDGES) return;
    const k = `${from}\0${to}\0${kind}\0${meta.via || ''}`;
    if (edgeSet.has(k)) return;
    edgeSet.add(k);
    edges.push({ from, to, kind, ...meta });
  };

  for (const c of (impact && impact.changed) || []) {
    ensureNode(`${c.path}#${c.symbol}`, { kind: 'symbol', symbol: c.symbol, path: c.path, line: (c.lines && c.lines[0]) || 1, changed: true });
  }

  for (const e of (impact && impact.edges) || []) {
    if (!e || !e.from || !e.to) continue;
    const fromId = `${e.from.path}#${e.from.symbol}`;
    const toId = `${e.to.path}#${e.to.symbol}`;
    ensureNode(fromId, { kind: 'symbol', symbol: e.from.symbol, path: e.from.path, line: e.from.line || 1 });
    ensureNode(toId, { kind: 'symbol', symbol: e.to.symbol, path: e.to.path, line: e.to.line || 1 });
    const edgeKind = (e.confidence === 'interface' || e.confidence === 'ast-dispatch')
      ? 'implements'
      : e.confidence === 'config'
        ? 'injects'
        : 'calls';
    addEdge(fromId, toId, edgeKind, { confidence: e.confidence, level: e.level, ...(e.via ? { via: e.via } : {}) });
  }

  for (const fl of [...((flowData && flowData.flows) || []), ...((flowData && flowData.witness_flows) || [])]) {
    const chain = fl.chain || [];
    for (let i = 0; i < chain.length; i += 1) {
      const n = chain[i];
      const nId = `${n.path}#${n.symbol}`;
      ensureNode(nId, {
        kind: i === 0 ? 'entrypoint' : 'symbol',
        symbol: n.symbol,
        path: n.path,
        line: n.line || 1,
        changed: Boolean(n.changed),
        tags: n.tags || [],
      });
      if (i > 0) {
        const prev = chain[i - 1];
        addEdge(`${prev.path}#${prev.symbol}`, nId, n.via ? 'implements' : 'calls', n.via ? { via: n.via } : {});
      }
    }
    const anchor = chain[chain.length - 1] || fl.entrypoint;
    const anchorId = anchor && anchor.path && anchor.symbol ? `${anchor.path}#${anchor.symbol}` : null;
    for (const s of fl.sinks || []) {
      const sId = `sink:${s.kind}:${s.path || ''}:${s.symbol}`;
      ensureNode(sId, { kind: s.kind === 'DB-write' ? 'entity_rw' : 'sink', symbol: s.symbol, path: s.path || null, line: s.line || null });
      if (anchorId) addEdge(anchorId, sId, s.kind === 'DB-write' ? 'entity_rw' : s.kind === 'Event/Outbox' ? 'async_topic' : 'calls', { in_tx: Boolean(s.in_tx) });
    }
    for (const ac of fl.async_consumers || []) {
      const acId = `${ac.path}#${ac.symbol}`;
      ensureNode(acId, { kind: 'async_consumer', symbol: ac.symbol, path: ac.path, line: ac.line || 1 });
      if (anchorId) addEdge(anchorId, acId, 'async_topic', { topic: ac.topic_or_event });
    }
  }

  return {
    schema_version: '3.0',
    nodes: [...nodeMap.values()],
    edges,
  };
}

module.exports = {
  buildInvertedIndex,
  buildHierarchyMaps,
  buildMethodReturnTypes,
  resolveChainedReceiver,
  buildTypedGraph,
};
