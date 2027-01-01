'use strict';
// Zero-token size-bounded graph community planner (A2): replaces the W0 LLM
// planner on PRs without a confirmed formal SPEC (or whenever ARW_GRAPH_PLANNER=on),
// capping unit explosion to K <= ARW_MAX_COMMUNITIES balanced disjoint slices
// with 0 seam units while preserving caller/flow/import/cochange cohesion.
const path = require('node:path');
const { envInt } = require('./util');
const git = require('./git');
const { buildUnits } = require('./plan');

function graphPlannerMode(env = process.env) {
  const v = String((env && env.ARW_GRAPH_PLANNER) || 'auto').trim().toLowerCase();
  if (v === 'on' || v === 'off') return v;
  return 'auto';
}

function commonDirDepth(a, b) {
  // Each slash in the shared prefix ends one complete directory. A
  // matching filename or a partial component never adds to the score.
  const left = String(a || '');
  const right = String(b || '');
  const end = Math.min(left.length, right.length);
  let depth = 0;
  for (let i = 0; i < end && left[i] === right[i]; i += 1) {
    if (left[i] === '/') depth += 1;
  }
  return depth;
}

// Parse local relative imports (TS/JS ESM/CJS, Python relative imports, Go same-package files)
// without requiring git ls-files or external parsers so multi-lang repos split cleanly.
function extractLocalImportEdges(checkout, head, reviewableFiles, { fileTexts = null } = {}) {
  const files = Array.isArray(reviewableFiles) ? reviewableFiles : [];
  const fileSet = new Set(files);
  const edges = [];
  const seen = new Set();
  const add = (a, b, w = 4, kind = 'import') => {
    if (!a || !b || a === b || !fileSet.has(a) || !fileSet.has(b)) return;
    const key = a < b ? `${a}\0${b}\0${kind}` : `${b}\0${a}\0${kind}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push({ a, b, w, kind });
  };

  const read = (f) => {
    if (fileTexts && typeof fileTexts[f] === 'string') return fileTexts[f];
    if (!checkout || !head) return null;
    try {
      return git.showFile(checkout, head, f);
    } catch {
      return null;
    }
  };

  const goByDir = new Map();
  for (const f of files) {
    if (/\.go$/i.test(f) && !/_test\.go$/i.test(f)) {
      const d = path.posix.dirname(f);
      if (!goByDir.has(d)) goByDir.set(d, []);
      goByDir.get(d).push(f);
    }
    const isJsTs = /\.(?:[cm]?[jt]sx?)$/i.test(f);
    const isPy = /\.py$/i.test(f);
    if (!isJsTs && !isPy) continue;
    const text = read(f);
    if (!text) continue;

    if (isJsTs) {
      const re = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"](\.[^'"]+)['"]/g;
      let m;
      while ((m = re.exec(text)) !== null) {
        const rel = m[1];
        const joined = path.posix.normalize(path.posix.join(path.posix.dirname(f), rel));
        const noJs = joined.replace(/\.m?jsx?$/i, '');
        const cands = [
          joined,
          `${joined}.ts`,
          `${joined}.tsx`,
          `${joined}.js`,
          `${joined}.jsx`,
          `${noJs}.ts`,
          `${noJs}.tsx`,
          `${noJs}.js`,
          `${joined}/index.ts`,
          `${joined}/index.tsx`,
          `${joined}/index.js`,
        ];
        const hit = cands.find((c) => fileSet.has(c));
        if (hit) add(f, hit, 4, 'import');
      }
    } else if (isPy) {
      const re = /^\s*from\s+(\.+)([A-Za-z0-9_.]*)\s+import\b/gm;
      let m;
      while ((m = re.exec(text)) !== null) {
        const dots = m[1].length;
        const mod = (m[2] || '').replace(/\./g, '/');
        let dir = path.posix.dirname(f);
        for (let up = 1; up < dots; up += 1) dir = path.posix.dirname(dir);
        const targetBase = mod ? path.posix.normalize(path.posix.join(dir, mod)) : dir;
        const cands = [`${targetBase}.py`, path.posix.join(targetBase, '__init__.py')];
        const hit = cands.find((c) => fileSet.has(c));
        if (hit) add(f, hit, 4, 'import');
      }
    }
  }
  for (const list of goByDir.values()) {
    for (let i = 1; i < list.length; i += 1) add(list[0], list[i], 3, 'go-pkg');
  }
  return edges;
}

function edgeWeightBetween(aSet, bSet, edgeMap) {
  let total = 0;
  for (const a of aSet) {
    const nbrs = edgeMap.get(a);
    if (!nbrs) continue;
    for (const [b, w] of nbrs) {
      if (bSet.has(b)) total += w;
    }
  }
  return total;
}

// Balanced greedy split for dense components sharing one directory or > maxFiles.
function greedyBalancedSplit(files, edgeMap) {
  const half = Math.ceil(files.length / 2);
  let seedA = files[0];
  let seedB = files[files.length - 1];
  let minAffinity = Infinity;
  for (let i = 0; i < files.length; i += 1) {
    const nbrs = edgeMap.get(files[i]);
    for (let j = i + 1; j < files.length; j += 1) {
      const w = nbrs ? (nbrs.get(files[j]) || 0) : 0;
      if (w < minAffinity) {
        minAffinity = w;
        seedA = files[i];
        seedB = files[j];
      }
    }
  }
  const groupA = [seedA];
  const groupB = [seedB];
  const setA = new Set(groupA);
  const setB = new Set(groupB);
  const rest = files.filter((f) => f !== seedA && f !== seedB).sort();

  for (const f of rest) {
    if (groupA.length >= half) {
      groupB.push(f);
      setB.add(f);
      continue;
    }
    if (groupB.length >= half) {
      groupA.push(f);
      setA.add(f);
      continue;
    }
    const nbrs = edgeMap.get(f);
    let wA = 0;
    let wB = 0;
    if (nbrs) {
      for (const [other, w] of nbrs) {
        if (setA.has(other)) wA += w;
        else if (setB.has(other)) wB += w;
      }
    }
    const dirA = Math.max(...groupA.map((x) => commonDirDepth(f, x)));
    const dirB = Math.max(...groupB.map((x) => commonDirDepth(f, x)));
    const scoreA = wA * 10 + dirA * 2 - groupA.length * 0.25;
    const scoreB = wB * 10 + dirB * 2 - groupB.length * 0.25;
    if (scoreA >= scoreB) {
      groupA.push(f);
      setA.add(f);
    } else {
      groupB.push(f);
      setB.add(f);
    }
  }
  return [groupA, groupB];
}

function splitOversizedComponent(comp, edgeMap, maxFiles) {
  if (comp.length <= maxFiles) return [comp];
  // First try splitting by subdirectory one segment deeper than common root.
  const dirs = comp.map((f) => (f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '.').split('/').filter(Boolean));
  let prefixLen = 0;
  if (dirs.length) {
    const first = dirs[0];
    while (prefixLen < first.length && dirs.every((d) => d.length > prefixLen && d[prefixLen] === first[prefixLen])) {
      prefixLen += 1;
    }
  }
  const buckets = new Map();
  for (let i = 0; i < comp.length; i += 1) {
    const key = dirs[i][prefixLen] || '.';
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(comp[i]);
  }
  let parts;
  if (buckets.size > 1 && [...buckets.values()].every((b) => b.length < comp.length)) {
    parts = [...buckets.values()];
  } else {
    parts = greedyBalancedSplit(comp, edgeMap);
  }
  const out = [];
  for (const p of parts) {
    if (p.length <= maxFiles) out.push(p);
    else if (p.length < comp.length) out.push(...splitOversizedComponent(p, edgeMap, maxFiles));
    else out.push(p);
  }
  return out;
}

function planGraphCommunities({
  reviewable = [],
  parsed = [],
  impact = null,
  flows = null,
  cochange = null,
  checkout = null,
  head = null,
  items = [],
  risks = null,
  singleRole = false,
  fileTexts = null,
  env = process.env,
} = {}) {
  const files = [...new Set((reviewable || []).filter(Boolean))].sort();
  const maxCommunities = Math.max(1, Math.min(20, envInt('ARW_MAX_COMMUNITIES', 6)));
  const maxFilesPerCommunity = Math.max(3, Math.min(100, envInt('ARW_MAX_COMMUNITY_FILES', 14)));

  if (!files.length) {
    return { units: [], required_coverage: [], errors: [], plan: { schema_version: '1.0', hypotheses: [], units: [], gaps: [], notes: 'graph community planner (empty)' }, meta: { communities: 0, sizes: [] } };
  }

  const fileSet = new Set(files);
  const idxOf = new Map(files.map((f, i) => [f, i]));
  const edges = [];
  const edgeMap = new Map();
  const addEdge = (a, b, w, kind) => {
    if (!a || !b || a === b || !fileSet.has(a) || !fileSet.has(b)) return;
    edges.push({ a, b, w, kind });
    if (!edgeMap.has(a)) edgeMap.set(a, new Map());
    if (!edgeMap.has(b)) edgeMap.set(b, new Map());
    edgeMap.get(a).set(b, (edgeMap.get(a).get(b) || 0) + w);
    edgeMap.get(b).set(a, (edgeMap.get(b).get(a) || 0) + w);
  };

  // 1. Structural impact caller <-> changed file edges
  const callerToTargets = new Map();
  for (const e of (impact && Array.isArray(impact.edges) ? impact.edges : [])) {
    const tgt = e.to && e.to.path;
    const callers = e.from ? [e.from] : (e.callers || []);
    for (const c of callers) {
      const src = c && c.path;
      if (src && tgt && src !== tgt && fileSet.has(src) && fileSet.has(tgt)) addEdge(src, tgt, 5, 'impact');
      if (src && tgt && fileSet.has(tgt)) {
        if (!callerToTargets.has(src)) callerToTargets.set(src, new Set());
        callerToTargets.get(src).add(tgt);
      }
    }
  }
  for (const tgts of callerToTargets.values()) {
    const arr = [...tgts].slice(0, 12);
    for (let i = 0; i < arr.length; i += 1) {
      for (let j = i + 1; j < arr.length; j += 1) addEdge(arr[i], arr[j], 3, 'shared-caller');
    }
  }

  // 2. Execution flow & entity sibling cohesion
  const allFlows = flows ? [...(flows.flows || []), ...(flows.witness_flows || [])] : [];
  for (const fl of allFlows) {
    const flFiles = [...new Set([...(fl.files || []), ...((fl.entity_siblings || []).map((s) => s.path))])].filter((p) => fileSet.has(p));
    for (let i = 0; i < flFiles.length; i += 1) {
      for (let j = i + 1; j < flFiles.length; j += 1) addEdge(flFiles[i], flFiles[j], 4, 'flow');
    }
  }

  // 3. Relative local imports (TS/JS/Py/Go)
  for (const ed of extractLocalImportEdges(checkout, head, files, { fileTexts })) {
    addEdge(ed.a, ed.b, ed.w, ed.kind);
  }

  // 4. Cochange partners inside PR
  for (const p of (cochange && Array.isArray(cochange.partners) ? cochange.partners : [])) {
    if (p && p.file && p.partner && fileSet.has(p.file) && fileSet.has(p.partner)) {
      addEdge(p.file, p.partner, 3, 'cochange');
    }
  }

  // 5. Same directory cohesion
  const byDir = new Map();
  for (const f of files) {
    const d = f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '.';
    if (!byDir.has(d)) byDir.set(d, []);
    byDir.get(d).push(f);
  }
  for (const list of byDir.values()) {
    for (let i = 1; i < list.length; i += 1) addEdge(list[0], list[i], 2, 'dir');
  }

  // Initial connected components
  const parent = files.map((_, i) => i);
  const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  const unite = (x, y) => {
    const rx = find(x);
    const ry = find(y);
    if (rx !== ry) parent[ry] = rx;
  };
  for (const ed of edges) unite(idxOf.get(ed.a), idxOf.get(ed.b));

  const compMap = new Map();
  for (let i = 0; i < files.length; i += 1) {
    const r = find(i);
    if (!compMap.has(r)) compMap.set(r, []);
    compMap.get(r).push(files[i]);
  }

  // Enforce maxFilesPerCommunity BEFORE merging small leftovers so dense graphs never form a 48-file mega-cluster
  let comps = [];
  for (const c of compMap.values()) {
    comps.push(...splitOversizedComponent(c, edgeMap, maxFilesPerCommunity));
  }

  // Merge smallest components up into highest-affinity partner until K <= maxCommunities
  const effectiveMaxFiles = Math.max(maxFilesPerCommunity, Math.ceil(files.length / maxCommunities));
  while (comps.length > maxCommunities) {
    comps.sort((a, b) => a.length - b.length || a[0].localeCompare(b[0]));
    const smallest = comps[0];
    const smallSet = new Set(smallest);
    let bestIdx = 1;
    let bestScore = -1e9;
    for (let j = 1; j < comps.length; j += 1) {
      const targetSet = new Set(comps[j]);
      const sharedW = edgeWeightBetween(smallSet, targetSet, edgeMap);
      let dirScore = 0;
      for (const fa of smallest) {
        for (const fb of comps[j]) dirScore = Math.max(dirScore, commonDirDepth(fa, fb));
      }
      const combinedLen = smallest.length + comps[j].length;
      const sizePenalty = combinedLen > effectiveMaxFiles ? (combinedLen - effectiveMaxFiles) * 20 : 0;
      const sc = sharedW * 10 + dirScore * 5 - comps[j].length * 0.25 - sizePenalty;
      if (sc > bestScore) {
        bestScore = sc;
        bestIdx = j;
      }
    }
    comps[bestIdx] = [...comps[bestIdx], ...smallest].sort();
    comps.shift();
  }

  const riskOf = (f) => (risks && typeof risks.get === 'function' ? Number(risks.get(f)) || 0 : 0);
  const compRisk = (c) => c.reduce((s, f) => s + riskOf(f), 0);
  comps.sort((a, b) => compRisk(b) - compRisk(a) || b.length - a.length || a[0].localeCompare(b[0]));

  const reviewItems = Array.isArray(items) ? items : [];
  const hasItems = reviewItems.length > 0;
  // Map review items to best matching community by path/filename mention, defaulting to C1 (highest-risk).
  const itemsByComp = comps.map(() => []);
  for (const item of reviewItems) {
    const text = `${item.title || ''} ${item.text || ''} ${item.where || ''}`.toLowerCase();
    let bestC = 0;
    let bestHits = 0;
    comps.forEach((c, ci) => {
      let hits = 0;
      for (const f of c) {
        const base = path.posix.basename(f).toLowerCase();
        if (text.includes(f.toLowerCase()) || (base.length >= 5 && text.includes(base))) hits += 1;
      }
      if (hits > bestHits) {
        bestHits = hits;
        bestC = ci;
      }
    });
    itemsByComp[bestC].push(item.id);
  }

  const planUnits = comps.map((compFiles, idx) => {
    const id = hasItems ? `B${idx + 1}` : `T${idx + 1}`;
    const kind = hasItems ? 'business' : 'technical';
    const dirs = [...new Set(compFiles.map((f) => (f.includes('/') ? path.posix.dirname(f) : '.')))];
    const dirSummary = dirs.length <= 2 ? dirs.join(', ') : `${dirs.slice(0, 2).join(', ')} (+${dirs.length - 2} dir${dirs.length - 2 === 1 ? '' : 's'})`;
    return {
      id,
      kind,
      desc: `Graph community ${idx + 1}/${comps.length} (${compFiles.length} file${compFiles.length === 1 ? '' : 's'}): ${dirSummary}`,
      files: compFiles,
      items: itemsByComp[idx],
    };
  });

  const plan = {
    schema_version: '1.0',
    hypotheses: [],
    units: planUnits,
    gaps: [],
    notes: `graph community planner (0-token, K=${comps.length}, max_size=${Math.max(...comps.map((c) => c.length))}, 0 seams)`,
  };
  const built = buildUnits(plan, files, reviewItems, { singleRole, risks });
  return {
    ...built,
    plan,
    meta: {
      communities: comps.length,
      sizes: comps.map((c) => c.length),
      import_edges: edges.filter((e) => e.kind === 'import').length,
    },
  };
}

module.exports = {
  graphPlannerMode,
  extractLocalImportEdges,
  splitOversizedComponent,
  planGraphCommunities,
};
