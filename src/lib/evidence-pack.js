'use strict';
// Deterministic evidence pack built at freeze time (no model). Workers use it
// for caller/consumer lookups instead of free filesystem search, which was
// measured at 3-7.5 minutes per command in the system this one is modelled on.
const git = require('./git');
const { grepFiles, showFile } = git;
const { analyzeImpact, renderImpact, indexAll } = require('./impact');
const { renderProfileSummary } = require('./repo-profile');
const { renderCochange } = require('./cochange');
const { buildCalleeCards, renderCalleeCards } = require('./callees');
const { buildFlowSpines, renderFlowSpines } = require('./flow-spine');
const { extractImplicitSpec, renderImplicitSpec } = require('./implicit-spec');
const { extractDbSchema, renderDbSchemaSummary } = require('./schema-reader');

const LIMITS = { refsPerSymbol: 50, symbols: 40, signalsPerFile: 10, signals: 200 };

const SKIP_PATTERNS = [
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|Pipfile\.lock|uv\.lock|gradle\.lockfile)$/,
  /\.min\.(js|css)$/,
  /(^|\/)(vendor|node_modules|dist|target|build|__generated__|generated-sources)\//,
  /\.(png|jpe?g|gif|ico|svg|pdf|jar|war|class|zip|gz|tgz|so|dll|exe|pyc|whl)$/i,
  /_pb2(_grpc)?\.py$/,
];

const LANGUAGES = {
  java: {
    match: /\.(java|kt)$/,
    // MyBatis mappers and Spring XML reference Java names, so XML is searched too.
    pathspecs: ['*.java', '*.kt', '*.xml'],
    declarations(line) {
      const out = [];
      const type = line.match(/\b(?:class|interface|enum|record|@interface)\s+([A-Z]\w*)/);
      if (type) out.push(type[1]);
      const method = line.match(
        /^\s*(?:@\w+(?:\([^)]*\))?\s+)*(?:(?:public|protected|private|static|final|abstract|synchronized|default|native)\s+)*(?:<[^>]+>\s+)?[\w.$<>[\],?]+(?:\s*<[^>]*>)?\s+([a-zA-Z_]\w*)\s*\([^;]*$/,
      );
      if (method && !JAVA_KEYWORDS.has(method[1])) out.push(method[1]);
      return out;
    },
    fileSymbol(path) {
      const m = path.match(/([A-Z]\w*)\.(java|kt)$/);
      return m ? [m[1]] : [];
    },
  },
  python: {
    match: /\.py$/,
    pathspecs: ['*.py', '*.toml', '*.cfg', '*.ini', '*.yaml', '*.yml'],
    declarations(line) {
      const m = line.match(/^\s*(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/);
      return m ? [m[1]] : [];
    },
    fileSymbol(path) {
      const m = path.match(/([A-Za-z_]\w*)\.py$/);
      return m && m[1] !== '__init__' ? [m[1]] : [];
    },
  },
  typescript: {
    match: /\.(tsx?|jsx?|mjs|cjs)$/i,
    pathspecs: ['*.ts', '*.tsx', '*.js', '*.jsx', '*.mjs', '*.cjs'],
    declarations(line) {
      const out = [];
      const m1 = line.match(/\b(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:class|interface|enum|type|function)\s+([A-Za-z_$]\w*)/);
      if (m1) out.push(m1[1]);
      const m2 = line.match(/\bexport\s+(?:const|let|var)\s+([A-Za-z_$]\w*)/);
      if (m2) out.push(m2[1]);
      return out;
    },
    fileSymbol(path) {
      const m = path.match(/([A-Za-z_]\w*)\.(?:tsx?|jsx?|mjs|cjs)$/i);
      return m && m[1] !== 'index' ? [m[1]] : [];
    },
  },
  go: {
    match: /\.go$/i,
    pathspecs: ['*.go'],
    declarations(line) {
      const m = line.match(/^\s*(?:func\s+(?:\([^)]*\)\s*)?|type\s+)([A-Za-z_]\w*)/);
      return m ? [m[1]] : [];
    },
    fileSymbol(path) {
      const m = path.match(/([A-Za-z_]\w*)\.go$/i);
      return m ? [m[1]] : [];
    },
  },
  swift: {
    match: /\.swift$/i,
    pathspecs: ['*.swift'],
    declarations(line) {
      const m = line.match(/\b(?:class|struct|enum|protocol|actor|func)\s+([A-Za-z_]\w*)/);
      return m ? [m[1]] : [];
    },
    fileSymbol(path) {
      const m = path.match(/([A-Z]\w*)\.swift$/);
      return m ? [m[1]] : [];
    },
  },
  rust: {
    match: /\.rs$/i,
    pathspecs: ['*.rs'],
    declarations(line) {
      const m = line.match(/\b(?:struct|enum|trait|fn)\s+([A-Za-z_]\w*)/);
      return m ? [m[1]] : [];
    },
    fileSymbol(path) {
      const m = path.match(/([A-Za-z_]\w*)\.rs$/);
      return m && m[1] !== 'lib' && m[1] !== 'mod' && m[1] !== 'main' ? [m[1]] : [];
    },
  },
};

const JAVA_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'new', 'else', 'throw', 'synchronized', 'super', 'this']);
// Names too generic to produce a meaningful caller list.
const STOP_SYMBOLS = new Set([
  'get', 'set', 'run', 'main', 'init', 'test', 'setUp', 'tearDown', 'toString', 'equals', 'hashCode', 'apply', 'call',
  'execute', 'handle', 'process', 'build', 'create', 'update', 'delete', 'save', 'find', 'value', 'values', 'of', 'from',
  '__init__', '__str__', '__repr__', '__eq__', '__hash__', 'self', 'cls', 'Test', 'Main', 'App', 'Config', 'Utils',
]);

const BOUNDARY_SIGNALS = [
  ...require('./adapters').allSignals(),
  ['resilience', /\btimeout\b/i],
  ['security', /\bjwt\b|\bcsrf\b/i],
];

function enclosingDeclaration(lang, lines, lineNo, maxWalk = 200) {
  for (let i = lineNo - 1; i >= 0 && i >= lineNo - 1 - maxWalk; i -= 1) {
    const found = lang.declarations(lines[i] || '');
    if (found.length) return found;
  }
  return [];
}

function isSkipped(path) {
  return SKIP_PATTERNS.some((re) => re.test(path));
}

function languageOf(path) {
  return Object.keys(LANGUAGES).find((name) => LANGUAGES[name].match.test(path)) || null;
}

const INDEXED_SRC_EXT_RE = /\.(java|py|tsx?|jsx?|mjs|cjs|go|kts?|swift|rs)$/i;

function nonIndexedConfigSpecs(pathspecs) {
  return (pathspecs || []).filter((g) => !INDEXED_SRC_EXT_RE.test(g.replace(/^\*/, 'x')));
}

// parsed: output of parsePatch; changed: output of git.changedFiles.
function buildEvidencePack({ onAnalysis, cwd, base, head, changed, parsed, related = [], profile = null, cochange = null, reviewer = false }) {
  const startedAt = Date.now();
  const byPath = new Map(parsed.map((f) => [f.path, f]));
  const reviewable = changed.filter((f) => !isSkipped(f.path));
  const skipped = changed.filter((f) => isSkipped(f.path));
  // Both declaration lookup and renderPack read the head through showFile.
  // Warm only those paths, leaving misses to the same per-file fallback.
  const revPaths = reviewable.filter((f) => f.status !== 'D').map((f) => f.path);
  if (revPaths.length > 1) git.warmBlobs(cwd, head, revPaths);

  const symbols = new Map(); // name -> { language, declared_in:Set }
  const addSymbol = (name, language, file) => {
    if (!name || name.length < 4 || STOP_SYMBOLS.has(name)) return;
    if (!symbols.has(name)) symbols.set(name, { language, declared_in: new Set() });
    symbols.get(name).declared_in.add(file);
  };
  const signals = [];
  let signalsTruncated = false;

  for (const f of reviewable) {
    const language = languageOf(f.path);
    const pf = byPath.get(f.path);
    if (language) {
      const lang = LANGUAGES[language];
      lang.fileSymbol(f.path).forEach((s) => addSymbol(s, language, f.path));
      const headLines = f.status === 'D' ? [] : String(showFile(cwd, head, f.path) || '').split('\n');
      for (const hunk of pf ? pf.hunks : []) {
        for (const l of hunk.lines) if (l.type !== ' ') lang.declarations(l.text).forEach((s) => addSymbol(s, language, f.path));
        // A body-only change leaves the declaration as context: find the
        // enclosing declaration of the first added line at head.
        const first = hunk.lines.find((l) => l.type === '+');
        if (first) enclosingDeclaration(lang, headLines, first.new_line).forEach((s) => addSymbol(s, language, f.path));
      }
    }
    let fileSignals = 0;
    for (const hunk of pf ? pf.hunks : []) {
      for (const l of hunk.lines) {
        if (l.type !== '+') continue;
        for (const [kind, re] of BOUNDARY_SIGNALS) {
          if (re.test(l.text)) {
            if (fileSignals >= LIMITS.signalsPerFile || signals.length >= LIMITS.signals) {
              signalsTruncated = true;
            } else {
              signals.push({ kind, path: f.path, line: l.new_line, text: l.text.trim().slice(0, 160) });
              fileSignals += 1;
            }
            break;
          }
        }
      }
    }
  }

  // Run impact analysis first so symbolRows reuses the persistent Brain posting index
  // instead of spawning 40 sequential `git grep` subprocesses across huge repositories.
  let impact = null;
  let sharedIndexes = null;
  let javaAst = null;
  const java = require('./java-capabilities');
  const javaFlags = java.features();
  if (process.env.ARW_IMPACT !== 'off') {
    try {
      impact = analyzeImpact({ cwd, base, parsed, related, retainDirect:reviewer, onIndexes: (list) => { sharedIndexes = list; }, onJava: ast => { javaAst = ast; } });
    } catch (err) {
      impact = { error: err.message, scanned: 0, changed: [], edges: [], truncated: false };
    }
  }

  const symbolList = [...symbols.entries()].slice(0, LIMITS.symbols);
  const symbolRows = [];
  if (sharedIndexes && sharedIndexes.length) {
    const graphIndex = require('./graph/graph-index');
    const inv = graphIndex.buildInvertedIndex(sharedIndexes);
    if (typeof inv.prefetch === 'function') inv.prefetch(symbolList.map(([name]) => name));
    // Batched lookup for non-indexed config extensions (e.g. Spring XML, YAML/TOML)
    const cfgMatchesBySym = new Map();
    const cfgSpecs = [...new Set(symbolList.flatMap(([, info]) => nonIndexedConfigSpecs(LANGUAGES[info.language].pathspecs)))];
    if (cfgSpecs.length && symbolList.length) {
      const symArgs = [];
      for (const [name] of symbolList) {
        symArgs.push('-e', name);
      }
      const cfgFilesRaw = git.git(cwd, ['grep', '-l', '-F', ...symArgs, head, '--', ...cfgSpecs], { allowFail: true });
      const headPrefix = `${head}:`;
      const cfgFiles = String(cfgFilesRaw || '')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => (l.startsWith(headPrefix) ? l.slice(headPrefix.length) : l))
        .slice(0, 80);
      if (cfgFiles.length) {
        const cfgBlobs = git.readBlobs(cwd, head, cfgFiles);
        for (const [name] of symbolList) cfgMatchesBySym.set(name, []);
        for (const f of cfgFiles) {
          const content = cfgBlobs.get(f);
          if (!content) continue;
          for (const [name] of symbolList) {
            if (content.includes(name)) cfgMatchesBySym.get(name).push(f);
          }
        }
      }
    }
    for (const [name, info] of symbolList) {
      const langRe = LANGUAGES[info.language].match;
      const codeHits = inv.lookup(name).filter((idx) => idx && idx.path && langRe.test(idx.path)).map((idx) => idx.path);
      const cfgHits = cfgMatchesBySym.get(name) || [];
      const merged = [...new Set([...codeHits, ...cfgHits])];
      const truncated = merged.length > LIMITS.refsPerSymbol;
      symbolRows.push({ name, language: info.language, declared_in: [...info.declared_in], referenced_in: merged.slice(0, LIMITS.refsPerSymbol), truncated });
    }
  } else {
    for (const [name, info] of symbolList) {
      const { files, truncated } = grepFiles(cwd, head, name, LANGUAGES[info.language].pathspecs, LIMITS.refsPerSymbol);
      symbolRows.push({ name, language: info.language, declared_in: [...info.declared_in], referenced_in: files, truncated });
    }
  }
  let callees = null;
  if (process.env.ARW_MAX_CALLEE_CARDS !== '0') {
    try {
      const idxList = sharedIndexes || indexAll(cwd).indexes;
      const upstream = (related || []).filter((r) => r && r.role === 'upstream');
      let disc = null;
      if (profile && (profile.build_systems || []).some((b) => b === 'maven' || b === 'gradle')) {
        try {
          disc = require('./discovery').discoverRepo({ checkout: cwd, rev: head });
        } catch {
          disc = null;
        }
      }
      callees = buildCalleeCards({ cwd, head, parsed, indexes: idxList, upstream, discovery: disc });
    } catch {
      callees = null;
    }
  }
  let javaEvidence = null;
  if (javaFlags.enabled) {
    try {
      javaEvidence = java.analyze({ cwd, base, head, parsed, changed: changed.map(f => f.path), ast: javaAst, scoped: impact?.javac_scope_mode === 'scoped' });
    } catch (err) {
      javaEvidence = { modules: [], facts: [], edges: [], checks: [], gaps: ['Java analysis unavailable: ' + err.message] };
    }
  }
  if(onAnalysis)onAnalysis(javaAst?.analysis,javaAst?.files,javaAst?.jdkHome);
  let flows = null, flowError = null;
  if (process.env.ARW_FULL_FLOW !== 'off') {
    try {
      const flowIndexes = sharedIndexes || (impact && !impact.error ? indexAll(cwd).indexes : []);
      flows = buildFlowSpines({ cwd, base, head, impact, callees, indexes: flowIndexes, parsed, semantic: javaFlags.context ? javaEvidence?.semantic : null, analysis: javaFlags.context ? javaAst?.analysis : null });
    } catch {
      flowError = 'FLOW_BUILD_FAILED';
    }
  }
  let dbSchema = null;
  try {
    dbSchema = extractDbSchema({ cwd, head, reviewable: revPaths });
  } catch {
    dbSchema = null;
  }
  let implicitSpec = null;
  try {
    implicitSpec = extractImplicitSpec({ cwd, head, reviewable: revPaths, sharedIndexes, flows, cochange, dbSchema });
  } catch {
    implicitSpec = null;
  }
  return {
    reviewable,
    skipped,
    symbols: symbolRows,
    symbols_truncated: symbols.size > LIMITS.symbols,
    signals,
    signals_truncated: signalsTruncated,
    impact,
    profile,
    cochange,
    callees,
    flows,
    ...(flowError ? { flow_error: flowError } : {}),
    db_schema: dbSchema,
    ...(javaEvidence ? { java_evidence: javaEvidence } : {}),
    implicit_spec: implicitSpec,
    brain_stats: sharedIndexes && sharedIndexes._brainStats ? sharedIndexes._brainStats : null,
    pre_freeze_ms: Date.now() - startedAt,
    text: renderPack({ base, head, reviewable, skipped, byPath, symbolRows, symbolsTruncated: symbols.size > LIMITS.symbols, signals, signalsTruncated, cwd })
      + renderProfileSummary(profile)
      + renderCochange(cochange)
      + renderDbSchemaSummary(dbSchema, { reviewable: revPaths })
      + renderImplicitSpec(implicitSpec)
      + renderCalleeCards(callees)
      + (impact?.error ? '\n## Impact analysis - UNAVAILABLE\nStructural analysis failed. Caller and reachability coverage are unknown.\n'
        : impact ? renderImpact(impact) : '')
      + renderFlowSpines(flows)
      + (javaEvidence ? java.render(javaEvidence, revPaths) : ''),
  };
}

function renderPack({ base, head, reviewable, skipped, byPath, symbolRows, symbolsTruncated, signals, signalsTruncated = false, cwd }) {
  const out = [];
  out.push('# Evidence pack (deterministic, built at freeze time; no model involved)');
  out.push(`base: ${base}`, `head: ${head}`, '');
  out.push(`## Changed files (${reviewable.length})`);
  for (const f of reviewable) {
    const pf = byPath.get(f.path);
    const size = pf ? ` (+${pf.added} -${pf.removed})` : '';
    const rename = f.old_path ? ` (from ${f.old_path})` : '';
    const lines = f.status === 'D' ? '' : ` [${countLines(showFile(cwd, head, f.path))} lines at head]`;
    out.push(`${f.status} ${f.path}${rename}${size}${lines} [${languageOf(f.path) || 'other'}]`);
  }
  if (skipped.length) {
    out.push('', `## Not reviewable (lockfiles, generated, vendored, binary) (${skipped.length})`);
    skipped.forEach((f) => out.push(`${f.status} ${f.path}`));
  }
  out.push('', `## Symbols -> referenced_in at head (cap ${LIMITS.refsPerSymbol} files per symbol)`);
  if (!symbolRows.length) out.push('(no symbols extracted)');
  for (const s of symbolRows) {
    out.push(`${s.name} [${s.language}] declared/changed in: ${s.declared_in.join(', ')}`);
    out.push(`  referenced_in (${s.referenced_in.length}${s.truncated ? '+, TRUNCATED' : ''}): ${s.referenced_in.join(', ') || '(none)'}`);
  }
  if (symbolsTruncated) out.push(`(symbol list truncated at ${LIMITS.symbols})`);
  out.push('', `## Boundary signals on added lines (cap ${LIMITS.signalsPerFile}/file, ${LIMITS.signals} total)`);
  if (!signals.length) out.push('(none)');
  signals.forEach((s) => out.push(`[${s.kind}] ${s.path}:${s.line}  ${s.text}`));
  if (signalsTruncated) out.push(`(boundary signal list truncated at ${LIMITS.signalsPerFile}/file or ${LIMITS.signals} total)`);
  out.push('', '## Notes');
  out.push('- Symbol lookup is lexical (whole-word git grep); dynamic dispatch, reflection and DI wiring are not resolved.');
  out.push('- Other services and repositories were not searched: cross-service impact is UNKNOWN unless shown above.');
  return `${out.join('\n')}\n`;
}

function countLines(text) {
  if (text == null) return 0;
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
}

module.exports = { buildEvidencePack, isSkipped, languageOf, LANGUAGES, LIMITS };
