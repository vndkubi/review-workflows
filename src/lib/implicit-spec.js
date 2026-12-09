'use strict';
// Zero-token implicit codebase spec & schema fact miner (Wave 5A / W5.1).
// Extracts deterministic negative guardrails, sibling defensive parity,
// entity/DTO nullability facts, and recent fix commits from existing static
// indexes, flow spines, and cochange analysis without any model call.
const fs = require('node:fs');
const path = require('node:path');
const git = require('./git');

const MAX_FALLBACK_FILES = 200;
const RELEVANT_EXT_RE = /\.(java|kt|scala|py|ts|tsx|js|jsx|sql)$/i;
const TEST_PATH_RE = /(?:^|\/)(?:__tests__|tests?|test-framework|spec|fixtures?)\/|Tests?\.(?:java|kt|scala)$|test_[^/]+\.py$|\.(?:test|spec)\.[jt]sx?$/i;

const DOMAIN_PATH_RE = /(?:^|\/)(?:domain|entit(?:y|ies)|models?|dto|dtos?|schemas?|vo|persistence|entity)\//i;
const ENTITY_ANNOT_RE = /@(?:Entity|Table|Document|MappedSuperclass|Embeddable|dataclass|BaseModel)\b|\bclass\s+\w+\s*\(\s*(?:models\.Model|BaseModel|SQLModel|Base)\b/;
const CONTROLLER_PATH_RE = /(?:^|\/)(?:web\/rest|controllers?|resources?|routes?|handlers?|endpoints?|api)\//i;
const CONTROLLER_ANNOT_RE = /@(?:Rest)?Controller\b|@RequestMapping\b|@Path\(|@(?:app|router|bp|blueprint)\.(?:route|get|post|put|patch|delete)\b/;
const EXCEPTION_ADVICE_RE = /@(?:Rest)?ControllerAdvice\b|@ExceptionHandler\b|@(?:app\.)?exception_handler\b|\(\s*err\s*,\s*req\s*,\s*res\s*,\s*next\s*\)/;

const CURRENCY_FIELD_RE = /\b(currency|currencyCode|currency_code|fxRate|fx_rate|exchangeRate|exchange_rate)\b/i;
const OWNER_FIELD_RE = /\b(userId|user_id|ownerId|owner_id|accountId|account_id|customerId|customer_id|createdBy|created_by|user|owner|account)\b/i;

const ENDPOINT_DECORATOR_RE = /@(?:GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping|RequestMapping|GET|POST|PUT|DELETE|PATCH|(?:app|router|bp|blueprint)\.(?:get|post|put|patch|delete|route))\b/;
const AUTH_GUARD_RE = /@(?:PreAuthorize|PostAuthorize|Secured|RolesAllowed)\b|SecurityContextHolder|Depends\s*\(\s*(?:get_current_user|require_|auth)|requireAuth|isAuthenticated|login_required|permission_classes/;
const TX_RE = /@Transactional\b|transaction\.atomic|@Transactional\(/;
const VALID_RE = /@Valid\b|@Validated\b/;
const VERSION_RE = /@Version\b/;

const NON_NULL_LINE_RE = /@(?:NotNull|NotBlank|NotEmpty|NonNull)\b|nullable\s*=\s*false|\bNOT\s+NULL\b/;
const NULLABLE_LINE_RE = /@Nullable\b|nullable\s*=\s*true|\bOptional\s*\[/;

function enabled(env = process.env) {
  return String((env && env.ARW_IMPLICIT_SPEC) || 'on').trim().toLowerCase() !== 'off';
}

function normPath(p) {
  return String(p || '').replace(/\\/g, '/');
}

function simpleName(filePath) {
  return path.posix.basename(normPath(filePath)).replace(/\.[^.]+$/, '');
}

function loadCorpus({ cwd, head = 'HEAD', reviewable = [], sharedIndexes = null }) {
  const byPath = new Map();
  const revPaths = [...new Set((reviewable || []).map(normPath).filter(Boolean))];
  const revSet = new Set(revPaths);
  if (Array.isArray(sharedIndexes)) {
    const selected = [];
    for (const idx of sharedIndexes) {
      if (!idx || !idx.path) continue;
      const p = normPath(idx.path);
      if (TEST_PATH_RE.test(p)) continue;
      if (idx.flags) {
        if (!revSet.has(p) && !idx.flags.domain && !idx.flags.controller && !idx.flags.exc_advice) continue;
      } else if (typeof idx.text !== 'string') {
        continue;
      }
      selected.push({ p, idx });
    }
    const prio = (x) => (revSet.has(x.p) ? 0 : (x.idx.flags && (x.idx.flags.exc_advice || x.idx.flags.domain)) ? 1 : 2);
    selected.sort((a, b) => prio(a) - prio(b) || a.p.localeCompare(b.p));
    const capped = selected.slice(0, Math.max(MAX_FALLBACK_FILES * 2, revPaths.length));
    if (capped.length && cwd) {
      try {
        require('./repo-brain').hydrateTexts(capped.map((x) => x.idx), { cwd, rev: head });
      } catch {
        /* fallback to lazy getter */
      }
    }
    for (const { p, idx } of capped) {
      if (typeof idx.text === 'string') byPath.set(p, { path: p, text: idx.text, index: idx });
    }
  }
  const missing = [];
  if (cwd) {
    if (!byPath.size) {
      let candidates = [];
      try {
        const entries = git.treeEntries(cwd, head);
        if (entries && entries.size) {
          candidates = [...entries.keys()].map(normPath).filter((p) => RELEVANT_EXT_RE.test(p) && !TEST_PATH_RE.test(p));
        }
      } catch {
        candidates = [];
      }
      if (!candidates.length && fs.existsSync(cwd)) {
        // Non-git or unindexed local fallback (bounded directory walk, max 200 files).
        const walk = (dir, relBase) => {
          if (candidates.length >= MAX_FALLBACK_FILES) return;
          let ents;
          try {
            ents = fs.readdirSync(dir, { withFileTypes: true });
          } catch {
            return;
          }
          for (const e of ents) {
            if (candidates.length >= MAX_FALLBACK_FILES) return;
            if (e.name === '.git' || e.name === 'node_modules' || e.name === 'target' || e.name === 'build') continue;
            const rel = relBase ? `${relBase}/${e.name}` : e.name;
            if (e.isDirectory()) walk(path.join(dir, e.name), rel);
            else if (RELEVANT_EXT_RE.test(rel) && !TEST_PATH_RE.test(rel)) candidates.push(rel);
          }
        };
        walk(cwd, '');
      }
      const priority = (p) => (revPaths.includes(p) ? 0 : DOMAIN_PATH_RE.test(p) || CONTROLLER_PATH_RE.test(p) ? 1 : 2);
      candidates.sort((a, b) => priority(a) - priority(b) || a.localeCompare(b));
      for (const p of candidates.slice(0, MAX_FALLBACK_FILES)) {
        if (!byPath.has(p)) missing.push(p);
      }
    } else {
      // Ensure reviewable TS/JS/SQL/Python files skipped by Java-only indexes are still loaded.
      for (const p of revPaths) {
        if (!byPath.has(p) && RELEVANT_EXT_RE.test(p) && !TEST_PATH_RE.test(p)) missing.push(p);
      }
    }
    if (missing.length) {
      let blobs = new Map();
      try {
        blobs = git.readBlobs(cwd, head, missing) || new Map();
      } catch {
        blobs = new Map();
      }
      for (const p of missing) {
        let content = blobs.get(p);
        if (content == null) {
          const abs = path.join(cwd, p);
          if (fs.existsSync(abs)) {
            try {
              content = fs.readFileSync(abs, 'utf8');
            } catch {
              content = null;
            }
          }
        }
        if (typeof content === 'string') byPath.set(p, { path: p, text: content, index: null });
      }
    }
  }
  return byPath;
}

function isDomainDoc(doc) {
  return DOMAIN_PATH_RE.test(doc.path) || ENTITY_ANNOT_RE.test(doc.text);
}

function isControllerDoc(doc) {
  return CONTROLLER_PATH_RE.test(doc.path) || CONTROLLER_ANNOT_RE.test(doc.text);
}

function extractDeclaredFields(doc) {
  if (doc.index && Array.isArray(doc.index.fields) && doc.index.fields.length) {
    return doc.index.fields
      .filter((f) => f && f.kind !== 'enum_const' && f.name)
      .map((f) => ({ name: f.name, line: f.start || 1 }));
  }
  const fields = [];
  const lines = doc.text.split(/\r?\n/);
  lines.forEach((raw, idx) => {
    const lineNo = idx + 1;
    const t = raw.trim();
    if (!t || t.startsWith('//') || t.startsWith('#') || t.startsWith('*') || t.startsWith('@')) return;
    // Java/Kotlin field: private Type name;
    const jm = /^(?:(?:public|protected|private|final|transient|volatile|val|var)\s+)+(?:[\w$<>,.?[\]\s]+?)\s+([A-Za-z_$][\w$]*)\s*(?:=|;|$)/.exec(t);
    if (jm && !/\bstatic\b/.test(t) && !t.includes('(')) {
      fields.push({ name: jm[1], line: lineNo });
      return;
    }
    // Python dataclass / Django / Pydantic / TS property: name: Type
    const pm = /^([A-Za-z_]\w*)\??\s*:\s*[\w[\].|"' ]+/.exec(t);
    if (pm && !/^(?:return|raise|if|else|for|while|class|def|async|import|from)\b/.test(pm[1])) {
      fields.push({ name: pm[1], line: lineNo });
    }
  });
  return fields;
}

function analyzeCurrencyFields(docs) {
  const samples = [];
  let domainFilesScanned = 0;
  let count = 0;
  for (const doc of docs) {
    if (!isDomainDoc(doc)) continue;
    domainFilesScanned += 1;
    for (const f of extractDeclaredFields(doc)) {
      if (CURRENCY_FIELD_RE.test(f.name)) {
        count += 1;
        if (samples.length < 6) samples.push({ path: doc.path, line: f.line, field: f.name });
      }
    }
  }
  return {
    count,
    domain_files_scanned: domainFilesScanned,
    single_currency_repo: domainFilesScanned >= 1 && count === 0,
    samples,
  };
}

function findTargetDomainDocs(docs, reviewableSet) {
  const domainDocs = docs.filter(isDomainDoc);
  const revDocs = docs.filter((d) => reviewableSet.has(d.path));
  const referencedNames = new Set();
  for (const rd of revDocs) {
    for (const dd of domainDocs) {
      const entity = simpleName(dd.path);
      if (entity.length >= 3 && new RegExp(`\\b${entity}\\b`).test(rd.text)) referencedNames.add(entity);
    }
  }
  return domainDocs.filter((dd) => reviewableSet.has(dd.path) || referencedNames.has(simpleName(dd.path)));
}

function analyzeOwnerFields(targetDomainDocs) {
  const withoutOwner = [];
  const withOwner = [];
  for (const doc of targetDomainDocs) {
    const entity = simpleName(doc.path);
    const fields = extractDeclaredFields(doc);
    if (!fields.length) continue;
    const ownerHits = fields.filter((f) => OWNER_FIELD_RE.test(f.name));
    if (!ownerHits.length) {
      withoutOwner.push({
        entity,
        path: doc.path,
        fields_sample: fields.slice(0, 8).map((f) => f.name),
      });
    } else {
      withOwner.push({
        entity,
        path: doc.path,
        owner_fields: ownerHits.slice(0, 4).map((f) => f.name),
      });
    }
  }
  return { without_owner: withoutOwner.slice(0, 8), with_owner: withOwner.slice(0, 8) };
}

function analyzeExceptionMappers(docs) {
  const mappers = [];
  for (const doc of docs) {
    if (!EXCEPTION_ADVICE_RE.test(doc.text)) continue;
    const lines = doc.text.split(/\r?\n/);
    for (let i = 0; i < lines.length && mappers.length < 6; i += 1) {
      const l = lines[i];
      if (EXCEPTION_ADVICE_RE.test(l)) {
        mappers.push({ path: doc.path, line: i + 1, detail: l.trim().slice(0, 110) });
        break;
      }
    }
  }
  return mappers;
}

function scanControllerEndpoints(doc) {
  const lines = doc.text.split(/\r?\n/);
  const hasClassVersion = VERSION_RE.test(doc.text);
  const classLevelAuth = (() => {
    const classIdx = lines.findIndex((l) => /\bclass\s+\w+/.test(l));
    if (classIdx < 0) return false;
    return AUTH_GUARD_RE.test(lines.slice(Math.max(0, classIdx - 8), classIdx + 1).join('\n'));
  })();
  let total = 0;
  let authCount = 0;
  let txCount = 0;
  let validCount = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (!ENDPOINT_DECORATOR_RE.test(lines[i])) continue;
    total += 1;
    const winStart = Math.max(0, i - 5);
    const winEnd = Math.min(lines.length, i + 5);
    const windowText = lines.slice(winStart, winEnd).join('\n');
    if (classLevelAuth || AUTH_GUARD_RE.test(windowText)) authCount += 1;
    if (TX_RE.test(windowText)) txCount += 1;
    if (VALID_RE.test(windowText)) validCount += 1;
  }
  return { total, authCount, txCount, validCount, hasVersion: hasClassVersion };
}

function analyzeSiblingParity(docs, reviewableSet, flows) {
  const ctrlDocs = docs.filter(isControllerDoc);
  const touchedDirs = new Set([...reviewableSet].map((p) => path.posix.dirname(p)));
  const relevantCtrls = ctrlDocs.filter((d) => reviewableSet.has(d.path) || touchedDirs.has(path.posix.dirname(d.path)));
  const pool = relevantCtrls.length ? relevantCtrls : ctrlDocs.slice(0, 12);
  const groups = new Map();
  for (const doc of pool) {
    const stats = scanControllerEndpoints(doc);
    if (!stats.total) continue;
    const dir = path.posix.dirname(doc.path);
    if (!groups.has(dir)) {
      groups.set(dir, { scope: dir === '.' ? doc.path : `${dir}/`, total_endpoints: 0, auth_annotated: 0, transactional_annotated: 0, valid_annotated: 0, sample_paths: [] });
    }
    const g = groups.get(dir);
    g.total_endpoints += stats.total;
    g.auth_annotated += stats.authCount;
    g.transactional_annotated += stats.txCount;
    g.valid_annotated += stats.validCount;
    if (g.sample_paths.length < 4) g.sample_paths.push(doc.path);
  }
  // Enrich with flow global guards summary if present.
  const globalGuards = (flows && Array.isArray(flows.global_guards)) ? flows.global_guards.slice(0, 6).map((g) => ({
    framework: g.framework,
    kind: g.kind,
    route_prefix: g.route_prefix || null,
    permit_all: Boolean(g.permit_all),
    path: g.path,
    line: g.line,
  })) : [];
  return {
    groups: [...groups.values()].slice(0, 6),
    global_guards: globalGuards,
  };
}

function analyzeNullability(targetDomainDocs) {
  const constraints = [];
  for (const doc of targetDomainDocs) {
    const lines = doc.text.split(/\r?\n/);
    for (let i = 0; i < lines.length && constraints.length < 16; i += 1) {
      const windowPrev = lines.slice(Math.max(0, i - 3), i + 1).join('\n');
      const cur = lines[i];
      const isNonNull = NON_NULL_LINE_RE.test(cur) || (/\b(private|protected|public|val|var)\b/.test(cur) && !cur.includes('(') && NON_NULL_LINE_RE.test(windowPrev));
      const isNullable = !isNonNull && (NULLABLE_LINE_RE.test(cur) || (/\b(private|protected|public|val|var)\b/.test(cur) && !cur.includes('(') && NULLABLE_LINE_RE.test(windowPrev)));
      if (!isNonNull && !isNullable) continue;
      // Only record on actual field/column declarations to avoid annotation duplicates.
      const fm = /\b([A-Za-z_$][\w$]*)\s*(?:=|;|:|\)|$)/.exec(cur.trim());
      const tsOpt = /^\s*([A-Za-z_$][\w$]*)\?:\s*/.exec(cur);
      if (NON_NULL_LINE_RE.test(cur) && !/\b(private|protected|public|NOT\s+NULL)\b/.test(cur) && i + 1 < lines.length) {
        // Annotation line sits directly above field line; let the field line record it.
        continue;
      }
      const fieldName = tsOpt ? tsOpt[1] : (fm ? fm[1] : simpleName(doc.path));
      if (!fieldName || /^(false|true|String|Integer|Long|BigDecimal|Instant|Date)$/.test(fieldName)) continue;
      constraints.push({
        path: doc.path,
        line: i + 1,
        field: fieldName,
        constraint: isNonNull ? 'non_null' : 'nullable',
        raw: cur.trim().slice(0, 100),
      });
    }
  }
  return constraints.slice(0, 12);
}

function extractImplicitSpec({ cwd, head = 'HEAD', reviewable = [], sharedIndexes = null, flows = null, cochange = null, dbSchema = null, env = process.env } = {}) {
  if (!enabled(env)) {
    return { skipped: true, reason: 'disabled (ARW_IMPLICIT_SPEC=off)' };
  }
  const reviewableSet = new Set((reviewable || []).map(normPath).filter(Boolean));
  const corpus = loadCorpus({ cwd, head, reviewable: [...reviewableSet], sharedIndexes });
  const docs = [...corpus.values()];
  if (!docs.length && !(cochange && Array.isArray(cochange.recent_fixes) && cochange.recent_fixes.length)) {
    return { skipped: true, reason: 'no source files indexed' };
  }

  const currency = analyzeCurrencyFields(docs);
  const targetDomains = findTargetDomainDocs(docs, reviewableSet);
  const owner = analyzeOwnerFields(targetDomains);
  const exceptionMappers = analyzeExceptionMappers(docs);
  const siblingParity = analyzeSiblingParity(docs, reviewableSet, flows);
  const nullability = analyzeNullability(targetDomains);
  const recentFixes = (cochange && Array.isArray(cochange.recent_fixes) ? cochange.recent_fixes : []).slice(0, 5);
  const dbConstraints = dbSchema && !dbSchema.skipped && Array.isArray(dbSchema.constraints) ? dbSchema.constraints.slice(0, 40) : [];

  return {
    skipped: false,
    files_scanned: docs.length,
    negative_guardrails: {
      currency,
      entities_without_owner: owner.without_owner,
      entities_with_owner: owner.with_owner,
      exception_mappers: exceptionMappers,
    },
    sibling_parity: siblingParity,
    nullability,
    db_constraints: dbConstraints,
    recent_fixes: recentFixes,
  };
}

function renderImplicitSpec(spec, { maxChars = 3200 } = {}) {
  if (!spec || spec.skipped) return '';
  const bullets = [];
  const ng = spec.negative_guardrails || {};
  if (ng.currency && ng.currency.single_currency_repo) {
    bullets.push(`- Currency model: 0 currency/FX fields across ${ng.currency.domain_files_scanned} domain/entity file(s) -> repo uses single currency (verify before claiming missing currency).`);
  }
  if (ng.entities_without_owner && ng.entities_without_owner.length) {
    for (const e of ng.entities_without_owner.slice(0, 4)) {
      bullets.push(`- Entity \`${e.entity}\` (${e.path}): has NO user/owner/account field (fields: ${e.fields_sample.join(', ') || 'none'}).`);
    }
  }
  if (ng.exception_mappers && ng.exception_mappers.length) {
    bullets.push(`- Exception mappers: ${ng.exception_mappers.map((m) => `${m.path}:${m.line}`).join(', ')}`);
  }
  const sp = spec.sibling_parity || {};
  for (const g of (sp.groups || []).slice(0, 4)) {
    bullets.push(`- Sibling parity (${g.scope}): ${g.auth_annotated}/${g.total_endpoints} endpoints have endpoint auth, ${g.transactional_annotated}/${g.total_endpoints} @Transactional, ${g.valid_annotated}/${g.total_endpoints} @Valid (${g.sample_paths.join(', ')})`);
  }
  for (const gg of (sp.global_guards || []).slice(0, 3)) {
    bullets.push(`- Global guard [${gg.framework}:${gg.kind}${gg.route_prefix ? ` ${gg.route_prefix}` : ''}${gg.permit_all ? ' permitAll' : ''}]: ${gg.path}:${gg.line}`);
  }
  if (spec.nullability && spec.nullability.length) {
    const nonNull = spec.nullability.filter((n) => n.constraint === 'non_null').slice(0, 6);
    if (nonNull.length) {
      bullets.push(`- Non-null entity/schema fields: ${nonNull.map((n) => `${simpleName(n.path)}.${n.field} (${n.path}:${n.line})`).join(', ')}`);
    }
  }
  if (spec.recent_fixes && spec.recent_fixes.length) {
    bullets.push(`- Recent fix commits on touched files: ${spec.recent_fixes.map((rf) => `${rf.sha} "${rf.subject}"`).join('; ')}`);
  }
  if (!bullets.length) return '';
  const body = ['', '## Implicit codebase spec (deterministic; verify before citing)', ...bullets, ''].join('\n');
  if (body.length <= maxChars) return body;
  return `${body.slice(0, Math.max(0, maxChars - 22))}\n... (truncated)\n`;
}

function selectImplicitSpecForFinding(spec, finding, { maxChars = 1000 } = {}) {
  if (!spec || spec.skipped || !finding) return '';
  const codeEvs = (finding.evidence || []).filter((e) => e && e.kind === 'code' && !e.repo);
  const paths = new Set(codeEvs.map((e) => normPath(e.path)));
  const hay = `${finding.title || ''} ${finding.asis || ''} ${finding.tobe || ''} ${codeEvs.map((e) => e.quote || '').join(' ')}`;
  const lines = [];
  const ng = spec.negative_guardrails || {};
  if (ng.currency && ng.currency.single_currency_repo && /\b(currency|fx|exchange|money|price|amount|total|decimal)\b/i.test(hay)) {
    lines.push(`- Negative guardrail (currency): 0 currency fields across ${ng.currency.domain_files_scanned} domain file(s); repo has no multi-currency contract.`);
  }
  if (ng.entities_without_owner && ng.entities_without_owner.length && /\b(auth|owner|user|tenant|permission|idor|access|unauthorized|ownership)\b/i.test(hay)) {
    for (const e of ng.entities_without_owner.slice(0, 3)) {
      lines.push(`- Negative guardrail (entity): \`${e.entity}\` (${e.path}) declares NO owner/userId field (fields: ${e.fields_sample.join(', ')}).`);
    }
  }
  const sp = spec.sibling_parity || {};
  if ((sp.groups || []).length && /\b(auth|permission|preauthorize|role|security|transactional|valid|parity|endpoint|controller)\b/i.test(hay)) {
    for (const g of sp.groups.slice(0, 2)) {
      lines.push(`- Sibling parity (${g.scope}): ${g.auth_annotated}/${g.total_endpoints} endpoint auth, ${g.transactional_annotated}/${g.total_endpoints} @Transactional (${g.sample_paths.slice(0, 2).join(', ')})`);
    }
  }
  if (ng.exception_mappers && ng.exception_mappers.length && /\b(exception|status|http|400|404|409|500|advice|handler|error)\b/i.test(hay)) {
    lines.push(`- Exception mappers in repo: ${ng.exception_mappers.slice(0, 3).map((m) => `${m.path}:${m.line}`).join(', ')}`);
  }
  const matchedNull = (spec.nullability || []).filter((n) => paths.has(n.path) || hay.includes(simpleName(n.path)) || hay.includes(n.field));
  if (matchedNull.length) {
    lines.push(`- Entity constraints: ${matchedNull.slice(0, 4).map((n) => `${simpleName(n.path)}.${n.field}=${n.constraint} (${n.path}:${n.line})`).join('; ')}`);
  }
  const hayLow = hay.toLowerCase();
  const matchedDb = (spec.db_constraints || []).filter((c) => {
    const tbl = String(c.table || '').toLowerCase();
    return (tbl && hayLow.includes(tbl.replace(/_/g, ''))) || (tbl && hayLow.includes(tbl)) || (c.columns || []).some((col) => col.length >= 4 && hayLow.includes(col.toLowerCase()));
  });
  if (matchedDb.length) {
    lines.push(`- DB schema constraints: ${matchedDb.slice(0, 4).map((c) => `${c.kind.toUpperCase()} ${c.table}(${(c.columns || []).join(',')}) @ ${c.path}:${c.line}`).join('; ')}`);
  }
  const matchedFixes = (spec.recent_fixes || []).filter((rf) => (rf.files || []).some((f) => paths.has(f)));
  if (matchedFixes.length) {
    lines.push(`- Recent fix history: ${matchedFixes.slice(0, 2).map((rf) => `${rf.sha} "${rf.subject}"`).join('; ')}`);
  }
  if (!lines.length) return '';
  const text = ['IMPLICIT_SPEC (deterministic repo facts; verify in repo before citing):', ...lines].join('\n');
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 18))}\n... (truncated)`;
}

module.exports = { extractImplicitSpec, renderImplicitSpec, selectImplicitSpecForFinding };
