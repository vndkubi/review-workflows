'use strict';
// Phase 5C TDD: Streaming W1 || W3 Unified Worker Pool & Pre-Fetched Scoped Unit Dossier.
const test = require('node:test');
const assert = require('node:assert/strict');
const { tmpDir, makeRepo, evidenceAt, coverageIdsOf, viewpointVerdicts, impactVerdicts, leadVerdicts } = require('./helpers');

const RUNS_DIR = tmpDir('arw-p5c-runs-');
process.env.ARW_RUNS_DIR = RUNS_DIR;
process.env.ARW_WT_DIR = tmpDir('arw-p5c-wt-');

const git = require('../src/lib/git');
const { freezeContext } = require('../src/lib/freeze');
const { runBatch } = require('../src/lib/driver');
const prompts = require('../src/lib/prompts');
const { writeJsonAtomic } = require('../src/lib/util');
const path = require('node:path');

const ORDER = 'src/main/java/com/acme/OrderService.java';
const CALLER = 'src/main/java/com/acme/CheckoutController.java';
const FEES = 'billing/fees.py';

function buildFixture() {
  const repo = makeRepo();
  const runDir = tmpDir('arw-p5c-run-');
  const units = [
    {
      id: 'B1',
      kind: 'business',
      desc: 'order service',
      roles: ['technical'],
      covers: [`file:${ORDER}`],
      depends_on: [],
      required: true,
      risk: 200,
      checks: [],
      impacts: [
        {
          id: 'C1',
          from: { path: CALLER, line: 9, symbol: 'quote' },
          to: { path: ORDER, symbol: 'discount' },
          confidence: 'resolved',
        },
      ],
      leads: [
        {
          id: 'L1',
          tool: 'structural',
          rule: 'arw.struct.demo',
          path: ORDER,
          line: 9,
          message: 'demo lead',
        },
      ],
    },
    {
      id: 'T1',
      kind: 'technical',
      desc: 'fees',
      roles: ['technical'],
      covers: [`file:${FEES}`],
      depends_on: [],
      required: true,
      risk: 100,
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
    identity: {
      repo: 'acme/shop',
      pr: 1,
      title: 'discount and fees',
      head_sha: repo.head,
      base_sha: repo.base,
      checkout: repo.dir,
    },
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
  return { repo, runDir, context, units };
}

test('inline synthesis keeps packet contents without exposing numeric internal paths', t => {
  const fs=require('node:fs');
  const {runDir,context}=buildFixture();
  const {revisionDir}=require('../src/lib/freeze');
  const {redactPayment}=require('../src/lib/payment-data');
  const copy={...context,context_id:'7'.repeat(16)};
  const dir=revisionDir(runDir,copy.context_id);
  fs.cpSync(revisionDir(runDir,context.context_id),dir,{recursive:true});
  const ref={unit_id:'T1',role:'technical',path:'packets/technical/T1.json'};
  const packet=path.join(dir,ref.path);
  const render=()=>prompts.synthesisPrompt(runDir,copy,{packetRefs:[ref],clusters:[],gaps:[],rebuttalOutcomes:[]});
  const old=process.env.ARW_SYNTHESIS_PACKET_CHARS;
  t.after(()=>{if(old===undefined)delete process.env.ARW_SYNTHESIS_PACKET_CHARS;else process.env.ARW_SYNTHESIS_PACKET_CHARS=old;});
  process.env.ARW_SYNTHESIS_PACKET_CHARS='10000';
  const priorMode=process.env.ARW_PAYMENT_DATA;
  t.after(()=>{if(priorMode===undefined)delete process.env.ARW_PAYMENT_DATA;else process.env.ARW_PAYMENT_DATA=priorMode;});
  const clean={...context,context_id:'abcdeffedcbaabcd'};
  const cleanDir=revisionDir(runDir,clean.context_id);
  fs.cpSync(revisionDir(runDir,context.context_id),cleanDir,{recursive:true});
  const cleanPath=path.join(cleanDir,ref.path);
  writeJsonAtomic(cleanPath,{summary:'verified summary'});
  const cleanRender=()=>prompts.synthesisPrompt(runDir,clean,{packetRefs:[ref],clusters:[],gaps:[],rebuttalOutcomes:[]});
  process.env.ARW_PAYMENT_DATA='auto';
  assert.ok(cleanRender().includes('('+cleanPath+')'));
  process.env.ARW_PAYMENT_DATA='restricted';
  assert.ok(cleanRender().includes('('+ref.path+')'));
  process.env.ARW_PAYMENT_DATA='auto';
  writeJsonAtomic(packet,{summary:'verified summary'});
  const inline=render();
  assert.ok(!inline.includes(packet));
  assert.ok(inline.includes(ref.path)&&inline.includes('verified summary'));
  assert.deepEqual(redactPayment(inline).redactions,[]);
  writeJsonAtomic(packet,{summary:'cvv=000 SYNTHETIC_PRIVATE'});
  assert.doesNotMatch(redactPayment(render()).text,/SYNTHETIC_PRIVATE/);
  process.env.ARW_SYNTHESIS_PACKET_CHARS='1';
  assert.ok(render().includes(packet+' (not inline: read it)'));
});

test('restricted review provides frozen source and relevant callers without directing tool use', () => {
  const old = process.env.ARW_PAYMENT_DATA;
  try {
    process.env.ARW_PAYMENT_DATA='restricted';
    const {repo,runDir,context,units}=buildFixture();
    require('fs').appendFileSync(path.join(repo.dir, ORDER), '\nWORKING_TREE_ONLY\n');
    const edges=[units[0].impacts[0],{id:'C99',from:{path:FEES,line:2},to:{path:CALLER}},
      {id:'C98',repo:'other',from:{path:FEES,line:2},to:{path:ORDER}}];
    const unit={id:'V0',kind:'viewpoint',hunt:true,covers:['viewpoint:V0','file:'+ORDER],roles:['technical'],depends_on:[]};
    const prompt=prompts.packetPrompt(runDir,context,{unit,role:'technical',dependencyRefs:[],packetPaths:[],sourceCallers:edges});
    assert.match(prompt,/SOURCE ONLY/);
    assert.doesNotMatch(prompt,/TOOL ROUTING|read head files directly|arw_read_lines|WORKING_TREE_ONLY/);
    assert.match(prompt,/CODE AT HEAD .*OrderService\.java/);
    assert.match(prompt,/CALLER .*CheckoutController\.java/);
    assert.doesNotMatch(prompt,/CALLER .*fees\.py/);
    const finding={id:'V0-technical-F1',title:'fixture',fix:{kind:'code_change',asis:'example'},
      evidence:[{kind:'code',path:ORDER,start_line:9,end_line:9}]};
    const rebuttal=prompts.rebuttalPrompt(runDir,context,{finding,callers:[edges[0]]});
    assert.match(rebuttal,/CODE AT BASE .*OrderService\.java/);
    assert.match(rebuttal.split('CODE AT BASE')[1],/9\| +return BigDecimal\.ZERO;/);
    assert.doesNotMatch(rebuttal,/CODE AT BASE .*fees\.py/);
    const baseBlocks=prompt.split('\n').filter(line=>line.startsWith('CODE AT BASE — '));
    assert.deepEqual(baseBlocks,['CODE AT BASE — '+ORDER+' lines 6-11']);
    assert.match(prompt.split(baseBlocks[0])[1].split('<<<END')[0],/9\| +return BigDecimal\.ZERO;/);
    assert.doesNotMatch(prompt,/CODE AT BASE .*?(?:fees\.py|CheckoutController\.java)/);
    assert.match(rebuttal,/CALLER .*CheckoutController\.java/);
    assert.doesNotMatch(rebuttal,/TOOL ROUTING|read head files directly|arw_read_lines|WORKING_TREE_ONLY/);
  } finally {
    if (old===undefined) delete process.env.ARW_PAYMENT_DATA;
    else process.env.ARW_PAYMENT_DATA=old;
  }
});

test('5C.1 streaming W1 || W3 starts blind rebuttal while slower W1 straggler is still running, bounded to workers, no duplicate rebuttals', async () => {
  const { repo, runDir, context } = buildFixture();
  const orderEv = evidenceAt(repo.dir, repo.head, ORDER, 'total.compareTo(THRESHOLD) > 0');
  const callerEv = evidenceAt(repo.dir, repo.head, CALLER, 'orders.discount(member, total)');
  const feesEv = evidenceAt(repo.dir, repo.head, FEES, 'if days > 30:');

  let inFlight = 0;
  let maxInFlight = 0;
  let t1Running = false;
  let rebuttalStartedDuringT1 = false;
  let rebuttalCalls = 0;

  let releaseT1;
  const t1Gate = new Promise((r) => {
    releaseT1 = r;
  });

  const executor = async (opts) => {
    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    try {
      const p = opts.prompt;
      const usage = { input_tokens: 100, cached_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 0 };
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
        rebuttalCalls += 1;
        if (t1Running) rebuttalStartedDuringT1 = true;
        // Let T1 finish once we've proven the overlap!
        releaseT1();
        return ok({
          schema_version: '1.0',
          context_digest: context.context_digest,
          finding_id: 'B1-technical-F1',
          finding_sha256: '0'.repeat(64),
          role: 'red-team',
          verdict: 'FINDING_STANDS',
          defense_attempted: 'checked caller CheckoutController.quote',
          reason: 'reachable via quote()',
          evidence: [callerEv],
        });
      }

      const m = p.match(/^JOB: first-pass packet for unit (\S+), role (\S+)\./m);
      const unitId = m[1];
      const role = m[2];
      if (unitId === 'T1') {
        t1Running = true;
        // Wait until rebuttal starts (or fail-safe timeout after 2s so test never hangs).
        await Promise.race([t1Gate, new Promise((r) => setTimeout(r, 2000))]);
        t1Running = false;
        return ok({
          schema_version: '1.0',
          context_digest: context.context_digest,
          unit_id: 'T1',
          role,
          summary: 'clean',
          dependency_refs: [],
          coverage: coverageIdsOf(p).map((id) => ({ id, disposition: 'reviewed', evidence: [feesEv], note: 'ok' })),
          item_verdicts: [],
          viewpoint_verdicts: viewpointVerdicts(p),
          impact_verdicts: impactVerdicts(p),
          lead_verdicts: leadVerdicts(p),
          findings: [],
          recommendation: 'no_findings',
        });
      }

      // Fast B1 unit: returns a P2 finding right away.
      return ok({
        schema_version: '1.0',
        context_digest: context.context_digest,
        unit_id: 'B1',
        role,
        summary: 'found threshold bug',
        dependency_refs: [],
        coverage: coverageIdsOf(p).map((id) => ({ id, disposition: 'reviewed', evidence: [orderEv], note: 'ok' })),
        item_verdicts: [],
        viewpoint_verdicts: viewpointVerdicts(p),
        impact_verdicts: impactVerdicts(p, () => ({ caller: 'C1', verdict: 'compatible', evidence: [callerEv], note: 'ok' })),
        lead_verdicts: leadVerdicts(p, () => ({ lead: 'L1', verdict: 'confirmed_defect', evidence: [orderEv], note: 'confirmed' })),
        findings: [
          {
            id: 'B1-technical-F1',
            severity: 'P2',
            category: 'defect',
            confidence: 'LIKELY',
            title: 'Boundary excludes threshold',
            asis: 'uses > 0',
            tobe: 'uses >= 0',
            impact: 'wrong discount',
            items: [],
            evidence: [orderEv],
            fix: {
              kind: 'code_change',
              asis: orderEv.quote,
              tobe: 'if (member && total.compareTo(THRESHOLD) >= 0) {',
              reason: 'inclusive threshold',
            },
            authority: { kind: 'inferred', id: 'engineering-judgement', source: orderEv },
            trigger: { given: 'total=1000000', when: 'discount()', then: 'returns 0' },
            verification: { method: 'inspected', detail: 'checked line 9', evidence: [] },
          },
        ],
        recommendation: 'findings',
      });
    } finally {
      inFlight -= 1;
    }
  };

  const prevStream = process.env.ARW_STREAM_W3;
  delete process.env.ARW_STREAM_W3; // default is on
  try {
    const val = await runBatch({ runDir, executor, workers: 2, skipSynthesis: true });
    assert.equal(val.status, 'EXECUTED_PASS', JSON.stringify(val.gaps));
    assert.equal(rebuttalStartedDuringT1, true, 'W3 blind rebuttal must start while slow W1 T1 is still running');
    assert.ok(maxInFlight <= 2, `concurrency exceeded workers=2 (saw ${maxInFlight})`);
    assert.equal(rebuttalCalls, 1, 'streamed rebuttal must not be re-run in final W3 sweep');
    assert.equal(val.findings[0].state, 'stands');
  } finally {
    if (prevStream === undefined) delete process.env.ARW_STREAM_W3;
    else process.env.ARW_STREAM_W3 = prevStream;
  }
});

test('5C.2 buildUnitDossier renders head-numbered hunks, caller and lead snippets, preserves shared prefix, respects cap, and skips plain/hunt units', () => {
  const { runDir, context, units } = buildFixture();
  assert.equal(typeof prompts.buildUnitDossier, 'function', 'prompts.buildUnitDossier must be exported');

  const b1 = units[0];
  const t1 = units[1];
  const dossier = prompts.buildUnitDossier(runDir, context, b1, 'technical');
  assert.ok(dossier.length > 0, 'dossier should be non-empty for substantive unit B1');
  // Must contain real line-numbered code from changed hunk in OrderService.java
  assert.match(dossier, /\d+\|\s+if \(member && total\.compareTo\(THRESHOLD\) > 0\)/);
  // Must contain caller snippet from CheckoutController.java
  assert.match(dossier, /CheckoutController\.java/);
  assert.match(dossier, /\d+\|\s+return total\.subtract\(orders\.discount\(member, total\)\);/);
  // Must contain explicit quote instruction
  assert.match(dossier, /never copy the "N\| " prefix into a quote/i);

  // packetPrompt preserves byte-identical shared prefix across B1 and T1!
  const pB1 = prompts.packetPrompt(runDir, context, { unit: b1, role: 'technical', dependencyRefs: [], packetPaths: [] });
  const pT1 = prompts.packetPrompt(runDir, context, { unit: t1, role: 'technical', dependencyRefs: [], packetPaths: [] });
  const splitMarker = 'JOB: first-pass packet for unit ';
  assert.equal(pB1.split(splitMarker)[0], pT1.split(splitMarker)[0], 'shared prefix before JOB: must stay 100% byte-identical');
  assert.ok(pB1.includes('scoped unit dossier'), 'B1 packetPrompt must include scoped unit dossier');
  assert.ok(pB1.indexOf('scoped unit dossier') > pB1.indexOf('COVERAGE IDS:'), 'dossier must appear at the tail after job metadata');

  // NEVER applied to plain (P0) or hunt (V0) units!
  const plainUnit = { id: 'P0', kind: 'viewpoint', hunt: true, plain: true, covers: [`viewpoint:P0`, `file:${ORDER}`], roles: ['technical'] };
  const huntUnit = { id: 'V0', kind: 'viewpoint', hunt: true, covers: [`viewpoint:V0`, `file:${ORDER}`], roles: ['technical'] };
  assert.equal(prompts.buildUnitDossier(runDir, context, plainUnit, 'technical'), '', 'P0-plain must never get unit dossier');
  assert.equal(prompts.buildUnitDossier(runDir, context, huntUnit, 'technical'), '', 'V0-hunt must never get unit dossier');

  // Respects ARW_UNIT_DOSSIER_CHARS=0 (off) and small numeric cap.
  const prev = process.env.ARW_UNIT_DOSSIER_CHARS;
  try {
    process.env.ARW_UNIT_DOSSIER_CHARS = '0';
    assert.equal(prompts.buildUnitDossier(runDir, context, b1, 'technical'), '', 'ARW_UNIT_DOSSIER_CHARS=0 disables dossier');
    process.env.ARW_UNIT_DOSSIER_CHARS = '500';
    const capped = prompts.buildUnitDossier(runDir, context, b1, 'technical');
    assert.ok(capped.length > 0 && capped.length <= 1200, `capped dossier should stay bounded (got ${capped.length})`);
    // Extract inner untrusted payload and verify it strictly obeys ARW_UNIT_DOSSIER_CHARS.
    const innerMatch = capped.match(/<<<UNTRUSTED[^\n]+>>>\n([\s\S]*?)\n<<<END UNTRUSTED/);
    assert.ok(innerMatch, 'expected untrusted wrapper');
    assert.ok(innerMatch[1].length <= 500, `inner dossier body (${innerMatch[1].length}) must not exceed ARW_UNIT_DOSSIER_CHARS=500`);
  } finally {
    if (prev === undefined) delete process.env.ARW_UNIT_DOSSIER_CHARS;
    else process.env.ARW_UNIT_DOSSIER_CHARS = prev;
  }
});

test('5C.3 streaming W1 || W3 immediately runs pending W3 rebuttals from already-accepted packets on a resumed run', async () => {
  const { repo, runDir, context } = buildFixture();
  const orderEv = evidenceAt(repo.dir, repo.head, ORDER, 'total.compareTo(THRESHOLD) > 0');
  const callerEv = evidenceAt(repo.dir, repo.head, CALLER, 'orders.discount(member, total)');
  const feesEv = evidenceAt(repo.dir, repo.head, FEES, 'if days > 30:');

  // Pre-seed B1/technical as ALREADY ACCEPTED on disk (no rebuttal yet), so on
  // resume only T1/technical remains in W1. Streaming W3 must immediately start
  // B1's rebuttal on the idle worker while slow T1 is still running!
  const { revisionDir } = require('../src/lib/freeze');
  const revDir = revisionDir(runDir, context.context_id);
  writeJsonAtomic(path.join(revDir, 'packets', 'technical', 'B1.json'), {
    schema_version: '1.0',
    context_digest: context.context_digest,
    unit_id: 'B1',
    role: 'technical',
    summary: 'found threshold bug',
    dependency_refs: [],
    coverage: [{ id: `file:${ORDER}`, disposition: 'reviewed', evidence: [orderEv], note: 'ok' }],
    item_verdicts: [],
    viewpoint_verdicts: [],
    impact_verdicts: [{ caller: 'C1', verdict: 'compatible', evidence: [callerEv], note: 'ok' }],
    lead_verdicts: [{ lead: 'L1', verdict: 'confirmed_defect', evidence: [orderEv], note: 'ok' }],
    findings: [
      {
        id: 'B1-technical-F1',
        severity: 'P2',
        category: 'defect',
        confidence: 'LIKELY',
        title: 'Boundary excludes threshold',
        asis: 'uses > 0',
        tobe: 'uses >= 0',
        impact: 'wrong discount',
        items: [],
        evidence: [orderEv],
        fix: { kind: 'code_change', asis: orderEv.quote, tobe: 'if (member && total.compareTo(THRESHOLD) >= 0) {', reason: 'inclusive' },
        authority: { kind: 'inferred', id: 'engineering-judgement', source: orderEv },
        trigger: { given: 'total=1000000', when: 'discount()', then: 'returns 0' },
        verification: { method: 'inspected', detail: 'checked line 9', evidence: [] },
      },
    ],
    recommendation: 'findings',
  });

  let t1Running = false;
  let rebuttalStartedDuringT1 = false;
  let releaseT1;
  const t1Gate = new Promise((r) => {
    releaseT1 = r;
  });

  const executor = async (opts) => {
    const p = opts.prompt;
    const usage = { input_tokens: 100, cached_input_tokens: 0, output_tokens: 40, reasoning_output_tokens: 0 };
    const ok = (obj) => ({
      ok: true, output: JSON.stringify(obj), exit_code: 0, elapsed_ms: 5, usage, turns: 1, commands: 0,
      error_class: null, error_message: null, model: 'fake', prompt_bytes: p.length,
    });
    if (p.includes('JOB: red-team rebuttal')) {
      if (t1Running) rebuttalStartedDuringT1 = true;
      releaseT1();
      return ok({
        schema_version: '1.0', context_digest: context.context_digest, finding_id: 'B1-technical-F1',
        finding_sha256: '0'.repeat(64), role: 'red-team', verdict: 'FINDING_STANDS',
        defense_attempted: 'checked caller', reason: 'reachable', evidence: [callerEv],
      });
    }
    t1Running = true;
    await Promise.race([t1Gate, new Promise((r) => setTimeout(r, 1500))]);
    t1Running = false;
    return ok({
      schema_version: '1.0', context_digest: context.context_digest, unit_id: 'T1', role: 'technical',
      summary: 'clean', dependency_refs: [],
      coverage: [{ id: `file:${FEES}`, disposition: 'reviewed', evidence: [feesEv], note: 'ok' }],
      item_verdicts: [], viewpoint_verdicts: [], impact_verdicts: [], lead_verdicts: [],
      findings: [], recommendation: 'no_findings',
    });
  };

  const prevStream = process.env.ARW_STREAM_W3;
  delete process.env.ARW_STREAM_W3;
  try {
    const val = await runBatch({ runDir, executor, workers: 2, skipSynthesis: true });
    assert.equal(val.status, 'EXECUTED_PASS');
    assert.equal(rebuttalStartedDuringT1, true, 'pending W3 rebuttal from already-valid B1 packet must start during slow T1 on resume');
  } finally {
    if (prevStream === undefined) delete process.env.ARW_STREAM_W3;
    else process.env.ARW_STREAM_W3 = prevStream;
  }
});
