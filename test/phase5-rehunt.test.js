'use strict';
// Phase 5D TDD: Structural Leads Wave 2 & Hotspot Mask-and-Rehunt.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { tmpDir, sh, write, makeRepo, evidenceAt, coverageIdsOf, viewpointVerdicts, impactVerdicts, leadVerdicts } = require('./helpers');

const RUNS_DIR = tmpDir('arw-p5d-runs-');
process.env.ARW_RUNS_DIR = RUNS_DIR;
process.env.ARW_WT_DIR = tmpDir('arw-p5d-wt-');

const git = require('../src/lib/git');
const { parsePatch } = require('../src/lib/patch');
const { indexAll } = require('../src/lib/impact');
const { buildCalleeCards } = require('../src/lib/callees');
const { scanStructuralLeads } = require('../src/lib/structural-leads');
const { freezeContext } = require('../src/lib/freeze');
const { runBatch } = require('../src/lib/driver');
const { verifyArtifacts } = require('../src/lib/artifacts');
const { writeJsonAtomic, readJson } = require('../src/lib/util');

function makeCustomRepo(baseFiles, headFiles) {
  const dir = tmpDir('arw-p5d-struct-');
  sh(dir, ['init', '-q', '-b', 'main']);
  for (const [p, c] of Object.entries(baseFiles)) write(dir, p, c);
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'base']);
  const base = git.revParse(dir, 'HEAD');
  for (const [p, c] of Object.entries(headFiles)) write(dir, p, c);
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'head']);
  const head = git.revParse(dir, 'HEAD');
  const patch = git.diffPatch(dir, base, head);
  const parsed = parsePatch(patch);
  return { dir, base, head, patch, parsed };
}

test('5D.1 Structural Leads Wave 2 catches for-loop string rescan and chained nullable derefs while avoiding false positives', () => {
  const r = makeCustomRepo(
    {
      'src/Lookup.java': [
        'public class Lookup {',
        '  public String findByName(String name) {',
        '    if (name == null) return null;',
        '    return name;',
        '  }',
        '  public String mustFind(String name) {',
        '    return name == null ? "" : name;',
        '  }',
        '}',
        '',
      ].join('\n'),
      'src/MongoPlugin.java': 'import java.util.*;\npublic class MongoPlugin {}\n',
      'src/Safe.ts': 'export function ok(opt: any) { return opt; }\n',
    },
    {
      'src/MongoPlugin.java': [
        'import java.util.*;',
        'public class MongoPlugin {',
        '  private Lookup lookup;',
        '  public String substitute(String query, Map<String, String> params, Optional<String> opt) {',
        '    for (Map.Entry<String, String> entry : params.entrySet()) {',
        '      String key = entry.getKey();',
        '      query = query.replace(key, entry.getValue());',
        '    }',
        '    // Outside the closed loop: must NOT fire loop-string-rescan!',
        '    query = query.replace("a", "b");',
        '    // Chained deref on known [RETURNS_NULL] callee -> MUST fire!',
        '    int len1 = lookup.findByName("x").length();',
        '    // Chained deref on orElse(null) -> MUST fire!',
        '    int len2 = opt.orElse(null).length();',
        '    // Safe non-nullable callee and safe default -> must NOT fire!',
        '    int len3 = lookup.mustFind("x").length();',
        '    int len4 = opt.orElse("fallback").length();',
        '    return query + len1 + len2 + len3 + len4;',
        '  }',
        '}',
        '',
      ].join('\n'),
      'src/Safe.ts': [
        'export function ok(opt: any, items: string[]) {',
        '  const v = opt.orElse(null)?.trim();',
        '  return v;',
        '}',
        '',
      ].join('\n'),
    },
  );

  const { indexes } = indexAll(r.dir);
  const callees = buildCalleeCards({ cwd: r.dir, head: r.head, parsed: r.parsed, indexes });
  const hits = scanStructuralLeads({
    checkout: r.dir,
    head: r.head,
    parsed: r.parsed,
    files: ['src/MongoPlugin.java', 'src/Safe.ts'],
    callees,
  });

  const loopHits = hits.filter((h) => h.rule === 'arw.struct.loop-string-rescan');
  assert.equal(loopHits.length, 1, `expected exactly 1 loop-string-rescan hit (inside for-loop only), got ${JSON.stringify(loopHits)}`);
  assert.equal(loopHits[0].line, 7);

  const chainedHits = hits.filter((h) => h.rule === 'arw.struct.chained-nullable-deref');
  assert.equal(chainedHits.length, 2, `expected 2 chained-nullable-deref hits (findByName + orElse(null)), got ${JSON.stringify(chainedHits)}`);
  assert.deepEqual(chainedHits.map((h) => h.line).sort((a, b) => a - b), [12, 14]);
  assert.equal(hits.filter((h) => h.path === 'src/Safe.ts').length, 0, 'optional chaining ?. must not fire');
});

test('5D.1b Structural Leads Wave 2 & callees edge cases: Optional combinators, multi-line sigs, 2nd call, string literals, braceless/closed loops', () => {
  const { extractContractTraits } = require('../src/lib/callees');
  // Multi-line Python & TS nullable return signatures must still be detected as returns_null.
  const pyMulti = [
    'def lookup_user(',
    '    self,',
    '    user_id: str,',
    ') -> Optional[User]:',
    '    return self.cache.get(user_id)',
  ].join('\n');
  assert.equal(extractContractTraits(pyMulti, 1, 5).returns_null, true, 'multi-line Python -> Optional[...] must detect returns_null');
  const tsMulti = [
    'export function findItem(',
    '  id: string,',
    '): Item | null {',
    '  return map.get(id);',
    '}',
  ].join('\n');
  assert.equal(extractContractTraits(tsMulti, 1, 5).returns_null, true, 'multi-line TS | null must detect returns_null');

  const r = makeCustomRepo(
    {
      'src/Repo.java': [
        'import java.util.Optional;',
        'public class Repo {',
        '  public Optional<String> findOpt(String id) {',
        '    if (id == null) return Optional.empty();',
        '    return Optional.of(id);',
        '  }',
        '  public String findNullable(String id) {',
        '    if (id == null) return null;',
        '    return id;',
        '  }',
        '}',
        '',
      ].join('\n'),
      'src/Edge.java': 'import java.util.*;\npublic class Edge {}\n',
    },
    {
      'src/Edge.java': [
        'import java.util.*;',
        'public class Edge {',
        '  private Repo repo;',
        '  private String parse(String s) {',
        '    if (s == null) return null;',
        '    return s;',
        '  }',
        '  public String run(String q, Map<String, String> params, String id) {',
        '    // Safe Optional combinators must NOT trigger chained-nullable-deref:',
        '    String safeOpt1 = repo.findOpt(id).orElse("default");',
        '    String safeOpt2 = repo.findOpt(id).orElse(null);',
        '    boolean safeOpt3 = repo.findOpt(id).isPresent();',
        '    // String literal mentioning .orElse(null).length() must NOT trigger:',
        '    String msg = "avoid opt.orElse(null).length() here";',
        '    // Unrelated receiver calling parse() must NOT collide with same-file private parse():',
        '    String parsed = OtherParser.parse(q).trim();',
        '    // First call guarded, SECOND call chained -> MUST trigger chained-nullable-deref on line 20!',
        '    String first = repo.findNullable(id);',
        '    if (first != null) q = first;',
        '    int boom = repo.findNullable(id).length();',
        '    // Closed loop followed by comment containing { must NOT trigger loop-string-rescan:',
        '    for (String k : params.keySet()) {',
        '      System.out.println(k);',
        '    } // brace { in comment',
        '    q = q.replace("x", "y");',
        '    // Braceless loop with nested parens MUST trigger loop-string-rescan on line 28:',
        '    for (String k : params.keySet())',
        '      q = q.replace(k, params.get(k));',
        '    return q + safeOpt1 + safeOpt2 + safeOpt3 + msg + parsed + boom;',
        '  }',
        '}',
        '',
      ].join('\n'),
    },
  );

  const { indexes } = indexAll(r.dir);
  const callees = buildCalleeCards({ cwd: r.dir, head: r.head, parsed: r.parsed, indexes });
  const hits = scanStructuralLeads({ checkout: r.dir, head: r.head, parsed: r.parsed, files: ['src/Edge.java'], callees });

  const chained = hits.filter((h) => h.rule === 'arw.struct.chained-nullable-deref');
  assert.deepEqual(
    chained.map((h) => h.line),
    [20],
    `expected chained-nullable-deref ONLY on line 20 (second call to findNullable), got ${JSON.stringify(chained)}`,
  );

  const loops = hits.filter((h) => h.rule === 'arw.struct.loop-string-rescan');
  assert.deepEqual(
    loops.map((h) => h.line),
    [28],
    `expected loop-string-rescan ONLY on line 28 (braceless loop), got ${JSON.stringify(loops)}`,
  );
});

function buildRehuntRun() {
  const repo = makeRepo();
  const runDir = tmpDir('arw-p5d-run-');
  const ORDER = 'src/main/java/com/acme/OrderService.java';
  const FEES = 'billing/fees.py';
  const units = [
    {
      id: 'B1',
      kind: 'business',
      desc: 'order service',
      roles: ['technical'],
      covers: [`file:${ORDER}`],
      depends_on: [],
      required: true,
      risk: 300,
      effort_boost: true,
      checks: [],
      impacts: [],
      leads: [],
    },
    {
      id: 'T1',
      kind: 'technical',
      desc: 'fees',
      roles: ['technical'],
      covers: [`file:${FEES}`],
      depends_on: [],
      required: true,
      risk: 50,
      checks: [],
      impacts: [],
      leads: [],
    },
  ];
  const review = {
    mode: 'multi-agent',
    units,
    required_coverage: [`file:${ORDER}`, `file:${FEES}`],
  };
  writeJsonAtomic(path.join(runDir, 'run.json'), {
    schema_version: '1.0',
    kind: 'pr-review',
    identity: { repo: 'acme/shop', pr: 7, title: 'order', head_sha: repo.head, base_sha: repo.base, checkout: repo.dir },
    review,
    phases: {},
  });
  const context = freezeContext({
    runDir,
    checkout: repo.dir,
    base: repo.base,
    head: repo.head,
    changed: git.changedFiles(repo.dir, repo.base, repo.head),
    reviewable: [ORDER, FEES],
    patch: git.diffPatch(repo.dir, repo.base, repo.head),
    review,
    inputs: [{ id: 'evidence-pack', kind: 'evidence', content: '# pack\n' }],
  });
  return { repo, runDir, context, ORDER, FEES };
}

test('5D.2 Hotspot Mask-and-Rehunt masks prior findings, runs at high effort, validates + red-teams new findings, and passes verifyArtifacts', async () => {
  const { repo, runDir, context, ORDER, FEES } = buildRehuntRun();
  const CALLER = 'src/main/java/com/acme/CheckoutController.java';
  const orderEv1 = evidenceAt(repo.dir, repo.head, ORDER, 'total.compareTo(THRESHOLD) > 0');
  const orderEv2 = evidenceAt(repo.dir, repo.head, ORDER, 'total.multiply(new BigDecimal("0.10"))');
  const callerEv = evidenceAt(repo.dir, repo.head, CALLER, 'orders.discount(member, total)');
  const feesEv = evidenceAt(repo.dir, repo.head, FEES, 'if days > 30:');

  let rehuntPromptSeen = null;
  let rehuntEffortSeen = null;
  const rebuttalsSeen = [];

  const executor = async (opts) => {
    const p = opts.prompt;
    const usage = { input_tokens: 100, cached_input_tokens: 0, output_tokens: 40, reasoning_output_tokens: 0 };
    const ok = (obj) => ({
      ok: true,
      output: JSON.stringify(obj),
      exit_code: 0,
      elapsed_ms: 5,
      usage,
      turns: 1,
      commands: 0,
      error_class: null,
      error_message: null,
      model: 'fake',
      prompt_bytes: p.length,
    });

    if (p.includes('JOB: red-team rebuttal')) {
      const m = p.match(/JOB: red-team rebuttal of finding (\S+)\./);
      const fid = m[1];
      rebuttalsSeen.push(fid);
      return ok({
        schema_version: '1.0',
        context_digest: context.context_digest,
        finding_id: fid,
        finding_sha256: '0'.repeat(64),
        role: 'red-team',
        verdict: 'FINDING_STANDS',
        defense_attempted: 'checked CheckoutController.quote',
        reason: 'reachable',
        evidence: [callerEv],
      });
    }

    if (p.includes('HOTSPOT MASK-AND-REHUNT')) {
      rehuntPromptSeen = p;
      rehuntEffortSeen = opts.effort;
      return ok({
        schema_version: '1.0',
        context_digest: context.context_digest,
        unit_id: 'B1_rehunt',
        role: 'technical',
        summary: 'found distinct null dereference defect',
        dependency_refs: [],
        coverage: [{ id: 'viewpoint:B1_rehunt', disposition: 'reviewed', evidence: [orderEv2], note: 're-inspected' }],
        item_verdicts: [],
        viewpoint_verdicts: [],
        impact_verdicts: [],
        lead_verdicts: [],
        findings: [
          {
            id: 'B1_rehunt-technical-F1',
            severity: 'P2',
            category: 'defect',
            confidence: 'LIKELY',
            title: 'Null total causes NPE in discount calculation',
            asis: 'total.compareTo throws NPE when total is null',
            tobe: 'guard total == null before compareTo',
            impact: 'crash on null total',
            items: [],
            evidence: [orderEv2],
            fix: {
              kind: 'code_change',
              asis: orderEv2.quote,
              tobe: 'return total == null ? BigDecimal.ZERO : total.multiply(new BigDecimal("0.10"));',
              reason: 'guard null',
            },
            authority: { kind: 'inferred', id: 'engineering-judgement', source: orderEv2 },
            trigger: { given: 'total=null', when: 'discount(true, null)', then: 'throws NullPointerException' },
            verification: { method: 'inspected', detail: 'read discount()', evidence: [] },
          },
        ],
        recommendation: 'findings',
      });
    }

    const m = p.match(/^JOB: first-pass packet for unit (\S+), role (\S+)\./m);
    const unitId = m[1];
    const role = m[2];
    if (unitId === 'B1') {
      return ok({
        schema_version: '1.0',
        context_digest: context.context_digest,
        unit_id: 'B1',
        role,
        summary: 'boundary issue',
        dependency_refs: [],
        coverage: coverageIdsOf(p).map((id) => ({ id, disposition: 'reviewed', evidence: [orderEv1], note: 'ok' })),
        item_verdicts: [],
        viewpoint_verdicts: viewpointVerdicts(p),
        impact_verdicts: impactVerdicts(p),
        lead_verdicts: leadVerdicts(p),
        findings: [
          {
            id: 'B1-technical-F1',
            severity: 'P2',
            category: 'defect',
            confidence: 'LIKELY',
            title: 'Boundary excludes exact threshold 1000000',
            asis: 'uses > 0',
            tobe: 'uses >= 0',
            impact: 'wrong discount',
            items: [],
            evidence: [orderEv1],
            fix: { kind: 'code_change', asis: orderEv1.quote, tobe: 'if (member && total.compareTo(THRESHOLD) >= 0) {', reason: 'inclusive' },
            authority: { kind: 'inferred', id: 'engineering-judgement', source: orderEv1 },
            trigger: { given: 'total=1000000', when: 'discount()', then: 'returns 0' },
            verification: { method: 'inspected', detail: 'checked line 9', evidence: [] },
          },
        ],
        recommendation: 'findings',
      });
    }
    return ok({
      schema_version: '1.0',
      context_digest: context.context_digest,
      unit_id: 'T1',
      role,
      summary: 'clean',
      dependency_refs: [],
      coverage: coverageIdsOf(p).map((id) => ({ id, disposition: 'reviewed', evidence: [feesEv], note: 'ok' })),
      item_verdicts: [],
      viewpoint_verdicts: [],
      impact_verdicts: [],
      lead_verdicts: [],
      findings: [],
      recommendation: 'no_findings',
    });
  };

  const prev = process.env.ARW_HOTSPOT_REHUNT;
  process.env.ARW_HOTSPOT_REHUNT = 'on';
  try {
    const val = await runBatch({ runDir, executor, workers: 2, skipSynthesis: true });
    assert.equal(val.status, 'EXECUTED_PASS', JSON.stringify(val.gaps));
    assert.ok(rehuntPromptSeen, 'hotspot mask-and-rehunt job must have run');
    assert.equal(rehuntEffortSeen, 'high', 'rehunt must run at high effort');
    assert.match(rehuntPromptSeen, /Boundary excludes exact threshold 1000000/, 'prior finding title must be masked in rehunt prompt');
    assert.match(rehuntPromptSeen, /OrderService\.java:\d+-\d+/, 'prior finding location must be masked in rehunt prompt');
    assert.equal(rehuntPromptSeen.includes('scoped unit dossier'), false, 'rehunt prompt must NOT append unit dossier (must encourage full shell/callee inspection like V0/P0)');
    assert.ok(rebuttalsSeen.includes('B1_rehunt-technical-F1'), 'new rehunt finding must be challenged by blind W3 red-team');
    assert.ok(val.findings.some((f) => f.id === 'B1_rehunt-technical-F1' && f.state === 'stands'), 'rehunt finding must surface in validation.findings');
    // Artifact hash binding invariant must pass!
    const runDoc = readJson(path.join(runDir, 'run.json'));
    assert.doesNotThrow(() => verifyArtifacts(runDir, val, runDoc));
  } finally {
    if (prev === undefined) delete process.env.ARW_HOTSPOT_REHUNT;
    else process.env.ARW_HOTSPOT_REHUNT = prev;
  }
});

test('5D.3 Hotspot Mask-and-Rehunt accepts empty findings cleanly and respects ARW_HOTSPOT_REHUNT=off', async () => {
  const { repo, runDir, context, ORDER, FEES } = buildRehuntRun();
  const orderEv1 = evidenceAt(repo.dir, repo.head, ORDER, 'total.compareTo(THRESHOLD) > 0');
  const feesEv = evidenceAt(repo.dir, repo.head, FEES, 'if days > 30:');
  let rehuntCalls = 0;

  const executor = async (opts) => {
    const p = opts.prompt;
    const usage = { input_tokens: 50, cached_input_tokens: 0, output_tokens: 20, reasoning_output_tokens: 0 };
    const ok = (obj) => ({
      ok: true, output: JSON.stringify(obj), exit_code: 0, elapsed_ms: 5, usage, turns: 1, commands: 0,
      error_class: null, error_message: null, model: 'fake', prompt_bytes: p.length,
    });
    if (p.includes('HOTSPOT MASK-AND-REHUNT')) {
      rehuntCalls += 1;
      return ok({
        schema_version: '1.0', context_digest: context.context_digest, unit_id: 'B1_rehunt', role: 'technical',
        summary: 'no distinct new defects', dependency_refs: [],
        coverage: [{ id: 'viewpoint:B1_rehunt', disposition: 'reviewed', evidence: [orderEv1], note: 'checked' }],
        item_verdicts: [], viewpoint_verdicts: [], impact_verdicts: [], lead_verdicts: [],
        findings: [], recommendation: 'no_findings',
      });
    }
    const m = p.match(/^JOB: first-pass packet for unit (\S+), role (\S+)\./m);
    const unitId = m[1];
    const role = m[2];
    if (unitId === 'B1') {
      return ok({
        schema_version: '1.0', context_digest: context.context_digest, unit_id: 'B1', role,
        summary: 'boundary issue', dependency_refs: [],
        coverage: coverageIdsOf(p).map((id) => ({ id, disposition: 'reviewed', evidence: [orderEv1], note: 'ok' })),
        item_verdicts: [], viewpoint_verdicts: [], impact_verdicts: [], lead_verdicts: [],
        findings: [{
          id: 'B1-technical-F1', severity: 'P2', category: 'defect', confidence: 'LIKELY',
          title: 'Boundary excludes threshold', asis: 'uses > 0', tobe: 'uses >= 0', impact: 'wrong', items: [],
          evidence: [orderEv1],
          fix: { kind: 'code_change', asis: orderEv1.quote, tobe: 'if (member && total.compareTo(THRESHOLD) >= 0) {', reason: 'inclusive' },
          authority: { kind: 'inferred', id: 'engineering-judgement', source: orderEv1 },
          trigger: { given: '1000000', when: 'discount()', then: '0' },
          verification: { method: 'inspected', detail: 'read', evidence: [] },
        }],
        recommendation: 'findings',
      });
    }
    return ok({
      schema_version: '1.0', context_digest: context.context_digest, unit_id: 'T1', role,
      summary: 'clean', dependency_refs: [],
      coverage: coverageIdsOf(p).map((id) => ({ id, disposition: 'reviewed', evidence: [feesEv], note: 'ok' })),
      item_verdicts: [], viewpoint_verdicts: [], impact_verdicts: [], lead_verdicts: [],
      findings: [], recommendation: 'no_findings',
    });
  };

  const prev = process.env.ARW_HOTSPOT_REHUNT;
  process.env.ARW_HOTSPOT_REHUNT = 'on';
  try {
    const val = await runBatch({ runDir, executor, workers: 2, skipRebuttals: true, skipSynthesis: true });
    assert.equal(val.status, 'EXECUTED_PASS');
    assert.deepEqual(val.gaps, []);
    assert.equal(rehuntCalls, 1);
  } finally {
    if (prev === undefined) delete process.env.ARW_HOTSPOT_REHUNT;
    else process.env.ARW_HOTSPOT_REHUNT = prev;
  }

  // Now verify ARW_HOTSPOT_REHUNT=off skips rehunt on a fresh run.
  const run2 = buildRehuntRun();
  rehuntCalls = 0;
  process.env.ARW_HOTSPOT_REHUNT = 'off';
  try {
    const val2 = await runBatch({ runDir: run2.runDir, executor, workers: 2, skipRebuttals: true, skipSynthesis: true });
    assert.equal(val2.status, 'EXECUTED_PASS');
    assert.equal(rehuntCalls, 0, 'ARW_HOTSPOT_REHUNT=off must not run rehunt');
  } finally {
    if (prev === undefined) delete process.env.ARW_HOTSPOT_REHUNT;
    else process.env.ARW_HOTSPOT_REHUNT = prev;
  }
});
