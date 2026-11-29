'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const plan = require('../src/lib/plan');

function mkParsed(files, linesPerFile = 20) {
  return files.map((f) => ({
    path: f,
    hunks: [{ lines: Array.from({ length: linesPerFile }, (_, i) => ({ type: '+', new_line: i + 1, text: `line ${i}` })) }],
  }));
}

function mkUnit(id, files, { kind = 'technical', risk = 10, leads = [], items = [], roles = ['technical'] } = {}) {
  return {
    id,
    kind,
    desc: `Unit ${id}`,
    covers: [...files.map((f) => `file:${f}`), ...items],
    depends_on: [],
    required: true,
    roles,
    risk,
    leads,
    status: 'NOT_RUN',
  };
}

test('coalesceSmallUnits leaves PRs with <= 12 substantive units untouched', () => {
  const units = Array.from({ length: 12 }, (_, i) => mkUnit(`T${i + 1}`, [`pkg/mod/f${i}.py`], { risk: 5 }));
  const parsed = mkParsed(units.map((u) => u.covers[0].slice(5)));
  const res = plan.coalesceSmallUnits(units, { parsed });
  assert.equal(res.coalesced, false);
  assert.equal(res.units.length, 12);
});

test('coalesceSmallUnits respects ARW_COALESCE_UNITS=off', () => {
  const units = Array.from({ length: 16 }, (_, i) => mkUnit(`T${i + 1}`, [`pkg/mod/f${i}.py`], { risk: 5 }));
  const parsed = mkParsed(units.map((u) => u.covers[0].slice(5)));
  const res = plan.coalesceSmallUnits(units, { parsed, env: { ARW_COALESCE_UNITS: 'off' } });
  assert.equal(res.coalesced, false);
  assert.equal(res.units.length, 16);
});

test('coalesceSmallUnits merges micro-units by coupling, directory, and low-risk tail while protecting high-risk, lead, and item units', () => {
  const units = [
    // Protected units: MUST NOT be merged
    mkUnit('B1', ['src/core/engine.py'], { kind: 'business', risk: 197, roles: ['business', 'technical'] }),
    mkUnit('B2', ['src/core/zip_bug.py'], { kind: 'business', risk: 40, leads: [{ tool: 'structural', rule: 'zip-dict-values' }], roles: ['business', 'technical'] }),
    mkUnit('B3', ['src/core/ac_rule.py'], { kind: 'business', risk: 20, items: ['I1'], roles: ['business', 'technical'] }),
    mkUnit('T0', ['src/big/a.py', 'src/big/b.py', 'src/big/c.py', 'src/big/d.py'], { risk: 30 }),
    // Tier 1: impact-coupled pair across directories (Python)
    mkUnit('T1', ['src/alpha/caller.py'], { risk: 50 }),
    mkUnit('T2', ['src/beta/callee.py'], { risk: 45 }),
    // Tier 2: same directory (Python)
    mkUnit('T3', ['src/workflow/proc_a.py'], { risk: 35 }),
    mkUnit('T4', ['src/workflow/proc_b.py'], { risk: 35 }),
    mkUnit('T5', ['src/workflow/proc_c.py'], { risk: 35 }),
    // Tier 2: different language in same directory (TS must NOT merge with Python!)
    mkUnit('T6', ['src/workflow/ui_a.ts'], { risk: 15 }),
    mkUnit('T7', ['src/workflow/ui_b.ts'], { risk: 15 }),
    // Tier 3: low-risk 1-file tail across separate directories (Python)
    mkUnit('T8', ['src/misc1/a.py'], { risk: 8 }),
    mkUnit('T9', ['src/misc2/b.py'], { risk: 6 }),
    mkUnit('T10', ['src/misc3/c.py'], { risk: 4 }),
    mkUnit('T11', ['src/misc4/d.py'], { risk: 3 }),
    // Seam unit referencing T3 + T4 (must be dropped when T3 & T4 merge into one unit)
    { id: 'S1', kind: 'seam', desc: 'Seam', covers: ['file:src/workflow/proc_a.py'], depends_on: ['T3', 'T4'], required: true, roles: ['technical'], status: 'NOT_RUN' },
    // Hunt unit must stay untouched
    { id: 'H1', kind: 'hunt', desc: 'Hunt', covers: ['file:src/core/engine.py'], depends_on: [], required: true, roles: ['hunt'], status: 'NOT_RUN' },
  ];
  const allFiles = [...new Set(units.flatMap((u) => u.covers.filter((c) => c.startsWith('file:')).map((c) => c.slice(5))))];
  const parsed = mkParsed(allFiles, 30);
  const impact = {
    edges: [{ from: { path: 'src/alpha/caller.py' }, to: { path: 'src/beta/callee.py' }, level: 1, confidence: 'resolved' }],
  };

  const res = plan.coalesceSmallUnits(units, { parsed, impact });
  assert.equal(res.coalesced, true);
  assert.ok(res.merged >= 5, `expected at least 5 merges, got ${res.merged}`);

  // Protected units must remain intact with their exact original files.
  const b1 = res.units.find((u) => u.id === 'B1');
  const b2 = res.units.find((u) => u.id === 'B2');
  const b3 = res.units.find((u) => u.id === 'B3');
  const t0 = res.units.find((u) => u.id === 'T0');
  assert.deepEqual(b1.covers, ['file:src/core/engine.py']);
  assert.deepEqual(b2.covers, ['file:src/core/zip_bug.py']);
  assert.deepEqual(b3.covers, ['file:src/core/ac_rule.py', 'I1']);
  assert.equal(t0.covers.length, 4);

  // Tier 1 impact-coupled pair merged together.
  const alphaUnit = res.units.find((u) => u.covers.includes('file:src/alpha/caller.py'));
  assert.ok(alphaUnit.covers.includes('file:src/beta/callee.py'), 'impact-coupled units should merge');

  // Tier 2 same-dir Python merged, TS stayed separate from Python.
  const wfPy = res.units.find((u) => u.covers.includes('file:src/workflow/proc_a.py'));
  assert.ok(wfPy.covers.includes('file:src/workflow/proc_b.py'));
  assert.ok(wfPy.covers.includes('file:src/workflow/proc_c.py'));
  assert.ok(!wfPy.covers.includes('file:src/workflow/ui_a.ts'), 'must not merge TS with Python');

  const wfTs = res.units.find((u) => u.covers.includes('file:src/workflow/ui_a.ts'));
  assert.ok(wfTs.covers.includes('file:src/workflow/ui_b.ts'), 'same-dir TS micro-units should merge');

  // 100% file coverage preserved across substantive units.
  const afterFiles = new Set(
    res.units
      .filter((u) => ['business', 'technical', 'orphan'].includes(u.kind))
      .flatMap((u) => u.covers.filter((c) => c.startsWith('file:')).map((c) => c.slice(5)))
  );
  for (const f of allFiles) assert.ok(afterFiles.has(f), `lost file coverage for ${f}`);

  // Hard cap: no coalesced unit exceeds 6 files.
  for (const u of res.units.filter((x) => x.coalesced_from)) {
    const fCount = u.covers.filter((c) => c.startsWith('file:')).length;
    assert.ok(fCount <= 6, `unit ${u.id} exceeded 6 files (${fCount})`);
  }

  // Collapsed seam S1 (T3 + T4 now same unit) should be removed; H1 preserved.
  assert.equal(res.units.some((u) => u.id === 'S1'), false);
  assert.equal(res.units.some((u) => u.id === 'H1'), true);
});
