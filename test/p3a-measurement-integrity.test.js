'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, makeRepo, scriptedExecutor } = require('./helpers');
const { sha256, writeJsonAtomic, ensureDir } = require('../src/lib/util');

const evalDir = tmpDir('arw-p3a-eval-');
process.env.ARW_EVAL_DIR = evalDir;
process.env.ARW_ENV_FILE = path.join(tmpDir('arw-p3a-env-'), '.env');

const evals = require('../src/lib/eval');
const { runModelJob } = require('../src/lib/driver');
const { avoidanceTelemetry, aggregateAvoidance } = require('../scripts/quality/analysis');
const adjudication = require('../scripts/quality/adjudication');
const { digest } = require('../scripts/quality/audit');

test('P3A-1: clean control FAR excludes incomplete clean controls while preserving observed alarms and labelled FP semantics', () => {
  const mk = (overrides) => ({
    id: 'c', clean: false, status: 'EXECUTED_PASS', complete: true, archetype: 'core',
    expected: 0, scored_expected: 0, found: 0, tp: 0, fp: 0, unlabelled: 0, not_expected: 0,
    clean_false_alarms: 0, labelled_clean_alarms: 0, clean_alarm: false,
    core_expected: 0, core_found: 0, severity_ok: 0, near_found: 0,
    cost: { calls: 1, input_tokens: 100, output_tokens: 10 }, wall_ms: 100,
    details: { expected: [], findings: [] },
    ...overrides,
  });

  // 1. 100% incomplete clean (like Phase 1D appsmith-clean-7086d6a9) + buggy TP -> FAR null, effective_precision null, FDR null!
  const bugPass = mk({ id: 'bug-1', expected: 1, scored_expected: 1, found: 1, tp: 2 });
  const cleanIncNoAlarm = mk({ id: 'clean-inc', clean: true, status: 'EXECUTED_FAIL', complete: false, clean_false_alarms: 0, clean_alarm: false });
  const t1 = evals.aggregate([bugPass, cleanIncNoAlarm]);
  assert.equal(t1.clean_cases, 0, 'incomplete clean must NOT enter clean_cases denominator');
  assert.equal(t1.clean_attempted_cases, 1);
  assert.equal(t1.clean_incomplete_cases, 1);
  assert.equal(t1.clean_false_alarm_rate, null, '0 completed clean controls => FAR must be null');
  assert.equal(t1.effective_precision, null, 'incomplete clean control alone must not create fake 100% effective precision');
  assert.equal(t1.fdr, null, 'incomplete clean control alone must not create fake 0% FDR');
  assert.equal(t1.by_archetype.core.clean_cases, 0);
  assert.equal(t1.by_archetype.core.clean_false_alarm_rate, null);
  const md1 = evals.renderScorecard({ id: 'r1', started_at: '2026-12-15', tool_sha256: 'a'.repeat(64), totals: t1, cases: [bugPass, cleanIncNoAlarm] });
  assert.match(md1, /FAR: N\/A|0\/1 completed/i);

  // 2. Incomplete clean with unlabelled alarm -> observed alarm preserved in clean_incomplete_alarms, FAR still null
  const cleanIncUnlabAlarm = mk({ id: 'clean-inc-u', clean: true, status: 'EXECUTED_FAIL', complete: false, clean_false_alarms: 2, clean_alarm: true, unlabelled: 2 });
  const t2 = evals.aggregate([bugPass, cleanIncUnlabAlarm]);
  assert.equal(t2.clean_cases, 0);
  assert.equal(t2.clean_false_alarms, 0);
  assert.equal(t2.clean_incomplete_alarms, 2, 'observed alarms on incomplete clean must stay visible');
  assert.equal(t2.clean_false_alarm_rate, null);
  assert.equal(t2.effective_precision, null);

  // 3. Incomplete clean with a known labelled FP -> labelled FP stays in precision/effective_precision, clean_cases stays 0, no double-count
  const cleanIncLabelFp = mk({ id: 'clean-inc-fp', clean: true, status: 'EXECUTED_FAIL', complete: false, not_expected: 1, fp: 1, clean_false_alarms: 1, labelled_clean_alarms: 1, clean_alarm: true });
  const t3 = evals.aggregate([mk({ id: 'bug-tp', expected: 1, scored_expected: 1, found: 1, tp: 1 }), cleanIncLabelFp]);
  assert.equal(t3.clean_cases, 0);
  assert.equal(t3.clean_incomplete_alarms, 1);
  assert.equal(t3.clean_false_alarm_rate, null);
  assert.equal(t3.fp, 1);
  assert.equal(t3.effective_fp, 1, 'known labelled FP must not be double-counted or erased');
  assert.equal(t3.effective_precision, 0.5);
  assert.equal(t3.fdr, 0.5);

  // 4. 1 completed clean (no alarm) + 1 incomplete clean -> FAR = 0/1 = 0
  const cleanPassOk = mk({ id: 'clean-ok', clean: true, status: 'EXECUTED_PASS', complete: true, clean_alarm: false });
  const t4 = evals.aggregate([cleanPassOk, cleanIncNoAlarm]);
  assert.equal(t4.clean_cases, 1);
  assert.equal(t4.clean_incomplete_cases, 1);
  assert.equal(t4.clean_false_alarm_rate, 0);

  // 5. 1 completed clean (with alarm) + 1 incomplete clean -> FAR = 1/1 = 1
  const cleanPassAlarm = mk({ id: 'clean-bad', clean: true, status: 'EXECUTED_PASS', complete: true, clean_false_alarms: 1, clean_alarm: true });
  const t5 = evals.aggregate([cleanPassAlarm, cleanIncNoAlarm]);
  assert.equal(t5.clean_cases, 1);
  assert.equal(t5.clean_false_alarm_rate, 1);
});

test('P3A-2: receipt lineage preserves candidate_sha256, execution_generation, receipt_id, and collision-safe attemptDir across reruns and retries', async () => {
  const prevNetBackoff = process.env.ARW_NETWORK_BACKOFF_MS;
  process.env.ARW_NETWORK_BACKOFF_MS = '1';
  try {
    const repo = makeRepo();
    const runDir = tmpDir('arw-p3a-drv-');
    const revDir = ensureDir(path.join(runDir, 'review', 'revisions', 'ctx1'));
    // Pre-seed a collision dir at T1-1 to prove exclusive mkdir never reuses an existing directory!
    ensureDir(path.join(revDir, 'attempts', 'T1-1'));
    fs.writeFileSync(path.join(revDir, 'attempts', 'T1-1', 'prompt.txt'), 'stale-prompt');

    const rawExec = (fn) => {
      let i = 0;
      return async (opts) => {
        const res = await fn(opts, i++);
        return {
          ok: true, output: null, exit_code: 0, elapsed_ms: 1,
          usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5, reasoning_output_tokens: 0 },
          turns: 1, commands: 0, error_class: null, error_message: null,
          model: opts.model || 'fake', prompt_bytes: opts.prompt.length,
          ...res,
        };
      };
    };

    const receipts = {};
    const makeCtx = (id) => ({ context_id: id, context_digest: 'd'.repeat(64), source: { checkout: repo.dir }, execution: { model: 'fake', effort: 'high' } });
    const makeEnv = (executor, ctxId = 'ctx1', rMap = receipts) => {
      const targetRevDir = ensureDir(path.join(runDir, 'review', 'revisions', ctxId));
      return {
        runDir, context: makeCtx(ctxId), executor, receipts: rMap,
        flushReceipts: () => writeJsonAtomic(path.join(targetRevDir, 'receipts.json'), rMap),
        verify: () => [],
        budget: { max_calls: 20, max_input_tokens: 1e7, max_output_tokens: 1e7 },
        log: () => {},
      };
    };
    const spec = {
      label: 'T1', outRel: 't1.json', model: 'fake', effort: 'high', text: true,
      buildPrompt: () => 'p',
      validate: (c) => (c.text === 'OK' ? [] : ['not ok']),
    };

    // Generation 1: subcall 1 network error WITH output '', subcall 2 returns 'BAD', attempt 2 returns null (failed), attempt 3 returns 'OK'
    const ex1 = rawExec((_opts, i) => {
      if (i === 0) return { ok: false, exit_code: 1, output: '', error_class: 'network', error_message: 'net' };
      if (i === 1) return { ok: true, output: 'BAD' };
      if (i === 2) return { ok: false, exit_code: 1, output: null, error_class: 'unknown', error_message: 'crash' };
      return { ok: true, output: 'OK' };
    });
    const r1 = await runModelJob(makeEnv(ex1), spec);
    assert.equal(r1.status, 'EXECUTED_PASS');

    // Generation 2 (re-running the SAME job into the SAME revDir): must get execution_generation=2 and NEVER overwrite Gen 1 raw-candidate.txt!
    const ex2 = rawExec(() => ({ ok: true, output: 'OK' }));
    const r2 = await runModelJob(makeEnv(ex2), spec);
    assert.equal(r2.status, 'EXECUTED_PASS');

    const list = receipts['t1.json'];
    assert.equal(list.length, 5, '4 calls in gen 1 + 1 call in gen 2');
    // Every receipt has unique receipt_id, unique attempt_dir, and accurate candidate_sha256
    assert.equal(new Set(list.map((r) => r.receipt_id)).size, list.length, 'receipt_id must be unique');
    assert.equal(new Set(list.map((r) => r.attempt_dir)).size, list.length, 'attempt_dir must never collide or reuse existing dirs');
    assert.ok(!list.some((r) => r.attempt_dir === 'attempts/T1-1'), 'must not reuse pre-existing attempts/T1-1');
    assert.equal(fs.readFileSync(path.join(revDir, 'attempts', 'T1-1', 'prompt.txt'), 'utf8'), 'stale-prompt');

    // Check exact candidate_sha256 & raw-candidate.txt persistence for empty string, normal string, and null
    assert.equal(list[0].execution_generation, 1);
    assert.equal(list[0].candidate_sha256, sha256(''), 'empty string output must hash sha256("") and persist raw-candidate.txt');
    assert.equal(fs.readFileSync(path.join(revDir, list[0].attempt_dir, 'raw-candidate.txt'), 'utf8'), '');
    assert.equal(list[1].candidate_sha256, sha256('BAD'));
    assert.equal(fs.readFileSync(path.join(revDir, list[1].attempt_dir, 'raw-candidate.txt'), 'utf8'), 'BAD');
    assert.equal(list[2].candidate_sha256, null, 'null output must record candidate_sha256: null');
    assert.equal(fs.existsSync(path.join(revDir, list[2].attempt_dir, 'raw-candidate.txt')), false);
    assert.equal(list[3].candidate_sha256, sha256('OK'));
    assert.equal(list[4].execution_generation, 2, 'second invocation of same job must increment execution_generation');
    assert.equal(list[4].candidate_sha256, sha256('OK'));
    assert.notEqual(list[4].attempt_dir, list[0].attempt_dir);

    // Failed response WITH non-null output must persist raw-candidate.txt BEFORE flushReceipts(),
    // and eval-measure.attemptFindings scans all persisted retry candidates.
    const measure = require('../src/lib/eval-measure');
    const retryPayload = JSON.stringify({ findings: [{ id: 'F1', evidence: [{ kind: 'code', path: 'a.js', start_line: 1, end_line: 1, quote: 'q' }] }] });
    let firstFlushExisted = null;
    const receipts2 = {};
    const revDir2 = ensureDir(path.join(runDir, 'review', 'revisions', 'ctx2'));
    const exFailWithOut = rawExec((_opts, i) => {
      if (i === 0) return { ok: false, exit_code: 1, output: retryPayload, error_class: 'unknown', error_message: 'partial' };
      return { ok: true, output: 'OK' };
    });
    const r3 = await runModelJob({
      ...makeEnv(exFailWithOut, 'ctx2', receipts2),
      flushReceipts: () => {
        if (firstFlushExisted === null) {
          const first = (receipts2['t1.json'] || [])[0];
          assert.ok(first && first.attempt === 1, 'first flush must carry attempt 1 receipt');
          firstFlushExisted = fs.existsSync(path.join(revDir2, first.attempt_dir, 'raw-candidate.txt'));
        }
        writeJsonAtomic(path.join(revDir2, 'receipts.json'), receipts2);
      },
    }, spec);
    assert.equal(r3.status, 'EXECUTED_PASS');
    assert.equal(firstFlushExisted, true, 'raw-candidate.txt must exist on the VERY FIRST flushReceipts() call');
    assert.equal(receipts2['t1.json'][0].candidate_sha256, sha256(retryPayload));
    assert.equal(measure.attemptFindings([revDir2]).length, 1, 'eval-measure scans persisted failed-attempt candidates');

    // Drift detected AFTER executor must NOT persist raw-candidate.txt
    const revDir3 = ensureDir(path.join(runDir, 'review', 'revisions', 'ctx3'));
    let verifyCalls = 0;
    await assert.rejects(
      () => runModelJob({
        ...makeEnv(rawExec(() => ({ ok: true, output: 'DRIFTED' })), 'ctx3', {}),
        verify: () => (++verifyCalls === 1 ? [] : ['checkout modified']),
      }, spec),
      /after T1: checkout modified/,
    );
    assert.equal(fs.existsSync(path.join(revDir3, 'attempts', 'T1-1', 'raw-candidate.txt')), false, 'drifted output must never be persisted');
  } finally {
    if (prevNetBackoff === undefined) delete process.env.ARW_NETWORK_BACKOFF_MS;
    else process.env.ARW_NETWORK_BACKOFF_MS = prevNetBackoff;
  }
});

test('P3A-3a: linked_when_eligible_rate denominator is independent of evidence_links presence and handles legacy rows honestly', () => {
  const unit = {
    id: 'T1',
    evidence_contract: {
      mode: 'required',
      repo: 'o/r',
      refs: [{ id: 'EG-1', path: 'a.js', line: 10 }, { id: 'EG-2', path: 'a.js', line: 99 }],
    },
  };
  const evAt10 = [{ kind: 'code', path: 'a.js', start_line: 10, end_line: 10, quote: 'x' }];
  // 3 eligible findings (all quote line 10 where EG-1 applies):
  // F1 has valid compatible EG-1 -> linked
  // F2 omitted evidence_links completely -> NOT linked, MUST stay in denominator!
  // F3 has incompatible EG-2 (line 99) -> NOT linked, MUST stay in denominator!
  const packets = [{
    unit_id: 'T1', role: 'technical', item_verdicts: [], viewpoint_verdicts: [], impact_verdicts: [],
    findings: [
      { id: 'T1-technical-F1', evidence: evAt10, evidence_links: { sources: [{ evidence_index: 0, role: 'trigger' }], supports: ['EG-1'], counter_evidence: [], graph_status: 'LINKED', limitations: [] } },
      { id: 'T1-technical-F2', evidence: evAt10 },
      { id: 'T1-technical-F3', evidence: evAt10, evidence_links: { sources: [{ evidence_index: 0, role: 'trigger' }], supports: ['EG-2'], counter_evidence: [], graph_status: 'LINKED', limitations: [] } },
    ],
  }];
  const units = new Map([['T1', unit]]);
  const t = avoidanceTelemetry({ packets, units, visible: new Set(['T1-technical-F1', 'T1-technical-F2', 'T1-technical-F3']), jobs: [] });
  assert.equal(t.accepted.eligible_findings, 3, 'denominator must include findings that omitted evidence_links');
  assert.equal(t.accepted.linked_eligible_findings, 1, 'only location-compatible EG-1 counts as linked');
  assert.ok(Math.abs(t.accepted.linked_when_eligible_rate - (1 / 3)) < 1e-9, 'expected 1/3, got ' + t.accepted.linked_when_eligible_rate);

  // Aggregation across rows sums numerator/denominator cleanly
  const agg = aggregateAvoidance([{ avoidance: t }, { avoidance: t }]);
  assert.equal(agg.accepted.eligible_findings, 6);
  assert.equal(agg.accepted.linked_eligible_findings, 2);
  assert.ok(Math.abs(agg.accepted.linked_when_eligible_rate - (1 / 3)) < 1e-9);

  // Historical row missing eligible_findings must yield null (unknown), never 0
  const legacyRow = { avoidance: { accepted: { findings_total: 1, findings_in_contract: 1, findings_with_links: 1, empty_graph_links: 0, counter_evidence_findings: 0 }, visible: {}, verdicts: { overall: { total: 0, cannot_determine: 0 } }, retries: {} } };
  const aggLegacy = aggregateAvoidance([legacyRow]);
  assert.equal(aggLegacy.accepted.eligible_findings, null);
  assert.equal(aggLegacy.accepted.linked_when_eligible_rate, null);
});

test('P3A-3b: scripts/adjudicate.js blind CLI never reads key.json, handles concurrency/crash/EOF/back/skip, and round-trips adjudication.load', async () => {
  const { PassThrough } = require('node:stream');
  const adjudicateCli = require('../scripts/adjudicate');
  const blindDir = tmpDir('arw-p3a-blind-');

  // Create 35 blind items (> 30 batch cap) + batches.json with only 2 items in random
  const items = Array.from({ length: 35 }, (_, i) => ({
    blind_id: `B${i + 1}`,
    case: 'case-uuid-1',
    severity: 'P2',
    title: `Finding ${i + 1}`,
    asis: 'old',
    tobe: 'new',
    impact: 'imp',
    evidence: [{ path: 'a.js', start_line: i + 1, end_line: i + 1, quote: 'code', commit: 'a'.repeat(40) }],
  }));
  const labelsInit = Object.fromEntries(items.map((x) => [x.blind_id, '']));
  const batches = { main: { random: ['B1', 'B2'], priority: ['B3'], hidden: ['B4'], controls: [] } };
  writeJsonAtomic(path.join(blindDir, 'blind.json'), items);
  writeJsonAtomic(path.join(blindDir, 'labels.json'), labelsInit);
  writeJsonAtomic(path.join(blindDir, 'batches.json'), batches);
  // Put malformed JSON in key.json — if adjudicate.js ever tries to parse key.json, it would throw!
  fs.writeFileSync(path.join(blindDir, 'key.json'), '{MUST_NEVER_BE_READ_DURING_BLIND_ADJUDICATION');

  // 1. --batch all returns ALL 35 items directly from blind.json (not truncated to batches.json)
  const sessAll = adjudicateCli.loadSession(blindDir, { batch: 'all' });
  assert.equal(sessAll.queue.length, 35);

  // 2. --batch all --corpus main MUST be rejected (batches.json cannot guarantee full corpus coverage)
  assert.throws(() => adjudicateCli.loadSession(blindDir, { batch: 'all', corpus: 'main' }), /corpus|all/i);

  // 3. --batch random --corpus main selects ['B1', 'B2'] without touching key.json
  const sessA = adjudicateCli.loadSession(blindDir, { batch: 'random', corpus: 'main' });
  const sessB = adjudicateCli.loadSession(blindDir, { batch: 'random', corpus: 'main' });
  assert.deepEqual(sessA.queue.map((x) => x.blind_id), ['B1', 'B2']);

  // 4. Concurrent session safety (B1): A saves B1=TP; B without changes saves nothing; B with B2=FP is rejected (never erases A's B1=TP!)
  adjudicateCli.applyChoice(sessA, 'B1', { action: 'tp', reason: 'Verified real null deref', root: 'R1', labels: ['E1'] });
  assert.equal(adjudicateCli.saveSession(sessA), true);
  assert.equal(adjudicateCli.saveSession(sessB), false, 'clean session must not rewrite disk');
  adjudicateCli.applyChoice(sessB, 'B2', { action: 'fp', reason: 'Stale writer B' });
  assert.throws(() => adjudicateCli.saveSession(sessB), /concurrent modification/i);
  const afterConflict = JSON.parse(fs.readFileSync(path.join(blindDir, 'labels.json'), 'utf8'));
  assert.equal(afterConflict.B1.decision, 'tp', 'A decision must remain intact after rejected B save');
  assert.equal(afterConflict.B2, '', 'rejected B decision must not be written');

  // Writer lock blocks second writer while --status read remains allowed; stale lock is reclaimed
  const lock = adjudicateCli.acquireWriterLock(blindDir);
  try {
    assert.throws(() => adjudicateCli.acquireWriterLock(blindDir), /writer lock is held/i);
    const readOnlySess = adjudicateCli.loadSession(blindDir, { batch: 'random', corpus: 'main' });
    assert.equal(adjudicateCli.statusSummary(readOnlySess).tp, 1);
  } finally {
    lock.release();
  }
  // Empty / malformed / incomplete lock file MUST fail closed (never reclaimed as stale)
  const lockFile = path.join(blindDir, 'adjudication.lock');
  for (const badContent of ['', '{', JSON.stringify({ pid: 999999 }), JSON.stringify({ pid: 'bad', host: require('node:os').hostname() })]) {
    fs.writeFileSync(lockFile, badContent);
    assert.throws(() => adjudicateCli.acquireWriterLock(blindDir), /writer lock is held/i);
    assert.equal(fs.readFileSync(lockFile, 'utf8'), badContent, 'fail-closed must never delete an empty or incomplete lock');
  }
  fs.unlinkSync(lockFile);

  // Stale lock with dead PID (ESRCH) on same host is safely reclaimed; racing Writer B during A's reclaim cannot steal or delete the lock
  writeJsonAtomic(lockFile, { pid: 999999, host: require('node:os').hostname(), token: 'dead' });
  let racerBlocked = false;
  let racerDuringReclaim = false;
  const esrchKill = (pid) => {
    if (pid === 999999) {
      const e = new Error('no such process');
      e.code = 'ESRCH';
      throw e;
    }
  };
  const racingFs = {
    ...fs,
    readFileSync(p, enc) {
      const data = fs.readFileSync(p, enc);
      if (!racerDuringReclaim && p === lockFile) {
        racerDuringReclaim = true;
        // Simulate Writer B concurrently trying to reclaim the exact same stale lock while Writer A holds reclaim mutex
        assert.throws(() => adjudicateCli.acquireWriterLock(blindDir, { killFn: esrchKill }), /held or being reclaimed/i);
        racerBlocked = true;
      }
      return data;
    },
  };
  const reclaimedA = adjudicateCli.acquireWriterLock(blindDir, { fsOps: racingFs, killFn: esrchKill });
  assert.equal(racerBlocked, true, 'concurrent reclaimer B must fail closed while A holds reclaim mutex');
  const winnerMeta = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  assert.equal(winnerMeta.token, reclaimedA.token, 'winner A lock must stay intact on disk');
  // Simulate Writer C sneaking in right after A unlinks stale lock before A links its own lock: A fails closed, C's lock stays intact!
  reclaimedA.release();
  writeJsonAtomic(lockFile, { pid: 999999, host: require('node:os').hostname(), token: 'dead2' });
  let handleC = null;
  const sneakFs = {
    ...fs,
    unlinkSync(p) {
      fs.unlinkSync(p);
      if (p === lockFile && !handleC) {
        handleC = adjudicateCli.acquireWriterLock(blindDir, { killFn: esrchKill });
      }
    },
  };
  assert.throws(() => adjudicateCli.acquireWriterLock(blindDir, { fsOps: sneakFs, killFn: esrchKill }), /acquired by another writer/i);
  assert.ok(handleC, 'fresh writer C acquired the lock cleanly');
  assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).token, handleC.token, 'writer C live lock must never be deleted by A');
  handleC.release();

  // 5. Skip on already-decided TP must NOT erase it; uncertain clears labels.json to '' and stores sidecar status
  const sess2 = adjudicateCli.loadSession(blindDir, { batch: 'random', corpus: 'main' });
  adjudicateCli.applyChoice(sess2, 'B1', { action: 'skip', note: 'move on' });
  assert.equal(sess2.labels.B1.decision, 'tp', 'skip on decided TP must preserve decision');
  adjudicateCli.applyChoice(sess2, 'B2', { action: 'uncertain', note: 'Need caller check' });
  adjudicateCli.saveSession(sess2);
  const savedLabels = JSON.parse(fs.readFileSync(path.join(blindDir, 'labels.json'), 'utf8'));
  assert.deepEqual(savedLabels.B1, { decision: 'tp', reason: 'Verified real null deref', root: 'R1', labels: ['E1'] });
  assert.equal(savedLabels.B2, '', 'uncertain must stay empty string in labels.json for loader compatibility');
  const savedProgress = JSON.parse(fs.readFileSync(path.join(blindDir, 'adjudication-progress.json'), 'utf8'));
  assert.equal(savedProgress.statuses.B2.status, 'uncertain');

  // 6. Crash reconciliation (B2): labels[B2] === '' while progress still says fp -> reloaded as pending everywhere
  const crashedProg = JSON.parse(fs.readFileSync(path.join(blindDir, 'adjudication-progress.json'), 'utf8'));
  crashedProg.statuses.B2 = { status: 'fp', at: new Date().toISOString() };
  writeJsonAtomic(path.join(blindDir, 'adjudication-progress.json'), crashedProg);
  const recovered = adjudicateCli.loadSession(blindDir, { batch: 'random', corpus: 'main' });
  assert.equal(recovered.progress.statuses.B2, undefined, 'stale fp progress must be cleared when labels.json is empty');
  assert.equal(adjudicateCli.statusSummary(recovered).pending, 1);
  assert.match(adjudicateCli.formatFinding(recovered.queue[1], 1, 2, recovered), /Status: UNDECIDED/);

  // 7. Interactive [b] back preserves B1, and EOF on every sub-prompt (main, reason, root, labels, note) exits cleanly without TypeError
  const runPipe = async (lines, sess) => {
    const inp = new PassThrough();
    const out = new PassThrough();
    let text = '';
    out.on('data', (c) => { text += c.toString('utf8'); });
    for (const l of lines) inp.write(l + '\n');
    inp.end();
    await adjudicateCli.runInteractive(sess, { input: inp, output: out });
    return text;
  };
  // Start at pending B2 -> press [b] to view B1 -> press [s] (blank note) -> skip keeps B1 TP -> quit [q]
  const backOut = await runPipe(['b', 's', '', 'q'], adjudicateCli.loadSession(blindDir, { batch: 'random', corpus: 'main' }));
  assert.match(backOut, /Finding 1 \/ 2  \[B1\]  Status: TP/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(blindDir, 'labels.json'), 'utf8')).B1.decision, 'tp');
  // EOF at reason, root, labels, and note sub-prompts:
  for (const script of [['t'], ['t', 'some reason'], ['t', 'some reason', 'R2'], ['u']]) {
    const eofSess = adjudicateCli.loadSession(blindDir, { batch: 'random', corpus: 'main' });
    const eofOut = await runPipe(script, eofSess);
    assert.match(eofOut, /Exited on EOF/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(blindDir, 'labels.json'), 'utf8')).B2, '', 'partial decision on EOF must not persist');
  }

  // 8. Stale blind.json digest during interactive save throws persistence error (NOT swallowed as 'Invalid input')
  const staleSess = adjudicateCli.loadSession(blindDir, { batch: 'random', corpus: 'main' });
  const mutated = [...items];
  mutated[0] = { ...mutated[0], title: 'TAMPERED' };
  writeJsonAtomic(path.join(blindDir, 'blind.json'), mutated);
  assert.throws(() => adjudicateCli.loadSession(blindDir, { batch: 'random', corpus: 'main' }), /stale|digest/i);
  await assert.rejects(() => runPipe(['f', 'real reason'], staleSess), /stale blind\.json digest/i);
  assert.equal(staleSess.labels.B2, '', 'failed save must roll back in-memory decision');

  // 9. Restore blind.json and verify real round-trip through scripts/quality/adjudication.js:load()
  writeJsonAtomic(path.join(blindDir, 'blind.json'), items);
  const keyObj = {
    B1: { corpus: 'main', run: 'r1', case_id: 'c1', repeat: 1, finding: 'F1', fingerprint: 'fp1', visible: true, artifact_digest: 'ad1', labels_hash: 'lh1' },
  };
  writeJsonAtomic(path.join(blindDir, 'key.json'), keyObj);
  const rows = [{
    corpus: 'main', run: 'r1', case_id: 'c1', repeat: 1, status: 'ELIGIBLE',
    artifact_digest: 'ad1', labels_hash: 'lh1',
    stages: { technical: {} }, rebuttal: { retained_tp: 0, withdrawn_unknown: 0, withdrawn_tp: 0, withdrawn_fp: 0 },
    labels: [{ id: 'E1', found: true, by: ['F1'] }],
    findings: [{ id: 'F1', stage: 'technical', visible: true, state: 'stands', evidence: 'VERIFIED', decision: 'UNLABELLED', fingerprint: 'fp1' }],
  }];
  const entries = [{ corpus: 'main', id: 'c1', labels_hash: 'lh1', confirmed: {}, labels: [{ id: 'E1' }] }];
  const loaded = adjudication.load(blindDir, rows, entries);
  assert.equal(loaded.count, 1);
  assert.equal(rows[0].findings[0].decision, 'CONFIRMED_TP');
  assert.equal(rows[0].findings[0].human_root, 'R1');
});
