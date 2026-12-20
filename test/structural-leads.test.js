'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { tmpDir, sh, write } = require('./helpers');
const git = require('../src/lib/git');
const { parsePatch } = require('../src/lib/patch');
const { indexAll } = require('../src/lib/impact');
const { buildCalleeCards, renderCalleeCards, extractContractTraits } = require('../src/lib/callees');
const { scanStructuralLeads } = require('../src/lib/structural-leads');
const { collectStatic } = require('../src/lib/static-evidence');
const { assignLeads } = require('../src/lib/lead-checks');

function makeGitRepo(baseFiles, headFiles) {
  const dir = tmpDir('arw-struct-leads-');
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
  const changed = git.changedFiles(dir, base, head);
  return { dir, base, head, patch, parsed, changed };
}

test('callees.js extracts [RETURNS_NULL] and [THROWS] contract traits and exports traitsByCall across files', () => {
  const traits = extractContractTraits(
    'public Resource findType(String name) {\n  if (name == null) return null;\n  throw new IllegalStateException();\n}',
    1,
    4,
    'java',
  );
  assert.equal(traits.returns_null, true);
  assert.equal(traits.throws, true);

  const r = makeGitRepo(
    {
      'src/Schema.java': 'public class Schema {\n  public String getResourceTypeResource(String id) {\n    if (id.isEmpty()) return null;\n    return id;\n  }\n}\n',
      'src/Perms.java': 'public class Perms {\n  private Schema schema;\n  public int check(String id) {\n    return 0;\n  }\n}\n',
    },
    {
      'src/Perms.java': 'public class Perms {\n  private Schema schema;\n  public int check(String id) {\n    String res = schema.getResourceTypeResource(id);\n    return res.length();\n  }\n}\n',
    },
  );
  const { indexes } = indexAll(r.dir);
  const callees = buildCalleeCards({ cwd: r.dir, head: r.head, parsed: r.parsed, indexes });
  assert.ok(callees.cards.length >= 1);
  const card = callees.cards.find((c) => c.symbol.includes('getResourceTypeResource'));
  assert.ok(card, 'expected Schema.getResourceTypeResource card');
  assert.equal(card.traits.returns_null, true);
  const md = renderCalleeCards(callees);
  assert.match(md, /\[RETURNS_NULL\]/);
  assert.ok(Array.isArray(callees.traitsByCall));
  assert.ok(callees.traitsByCall.some((t) => t.name === 'getResourceTypeResource' && t.traits.returns_null));
});

test('scanStructuralLeads fires all 7 high-precision detectors and stays silent on guarded/clean code', () => {
  const r = makeGitRepo(
    {
      'src/Schema.java': 'public class Schema {\n  public String getResourceTypeResource(String id) {\n    if (id.isEmpty()) return null;\n    return id;\n  }\n}\n',
      'src/Perms.java': 'import java.util.regex.*;\npublic class Perms {\n  private Schema schema;\n}\n',
      'src/validator.py': 'class OtherClass:\n    detector_type = "foo"\n\nclass BaseValidator:\n    type = "bar"\n',
      'src/guarded.py': 'def ok():\n    return 1\n',
    },
    {
      'src/Perms.java': [
        'import java.util.regex.*;',
        'public class Perms {',
        '  private Schema schema;',
        '  private static final Pattern BAD_REGEX = Pattern.compile("(a+)+b");',
        '  private static final Pattern OK_REGEX = Pattern.compile("[a-z]+");',
        '  private String unusedHelper() { return "x"; }',
        '  private String usedHelper() { return "y"; }',
        '  public String run(String id, String q) {',
        '    String res = schema.getResourceTypeResource(id);',
        '    int n = res.length();',
        '    String safe = schema.getResourceTypeResource(id);',
        '    if (safe != null) { n += safe.length(); }',
        '    Matcher m = OK_REGEX.matcher(q);',
        '    while (m.find()) {',
        '      q = q.replace(m.group(0), usedHelper());',
        '    }',
        '    return q + n;',
        '  }',
        '}',
        '',
      ].join('\n'),
      'src/validator.py': [
        'class OtherClass:',
        '    detector_type = "foo"',
        '',
        'class BaseValidator:',
        '    type = "bar"',
        '    def update(self, instance, validated_data):',
        '        instance.type = validated_data.get("detector_type")',
        '        ok = validated_data.get("type")',
        '        if self.initial_data.get("timestamp"):',
        '            return 1',
        '        if self.initial_data.get("age") is not None:',
        '            return 2',
        '        for eid, ev in zip(error_ids, events.values()):',
        '            pass',
        '        return ok',
        '',
      ].join('\n'),
      'src/guarded.py': 'def ok(ids, events, data):\n    if data.get("count") is not None:\n        return [events[i] for i in ids]\n    return []\n',
    },
  );

  const { indexes } = indexAll(r.dir);
  const callees = buildCalleeCards({ cwd: r.dir, head: r.head, parsed: r.parsed, indexes });
  const hits = scanStructuralLeads({
    checkout: r.dir,
    head: r.head,
    parsed: r.parsed,
    files: ['src/Perms.java', 'src/validator.py', 'src/guarded.py'],
    callees,
  });

  const rules = new Set(hits.map((h) => h.rule));
  assert.ok(rules.has('arw.struct.nullable-callee-unchecked'), `missing nullable lead in ${JSON.stringify(hits)}`);
  assert.ok(rules.has('arw.struct.regex-backtrack'), 'missing regex-backtrack lead');
  assert.ok(rules.has('arw.struct.loop-string-rescan'), 'missing loop-string-rescan lead');
  assert.ok(rules.has('arw.struct.unused-private-method'), 'missing unused-private-method lead');
  assert.ok(rules.has('arw.struct.falsy-zero-get'), 'missing falsy-zero-get lead');
  assert.ok(rules.has('arw.struct.zip-dict-values'), 'missing zip-dict-values lead');
  assert.ok(rules.has('arw.struct.undeclared-serializer-key'), 'missing undeclared-serializer-key lead');

  // Guarded / clean code must NOT fire false leads!
  assert.equal(hits.filter((h) => h.path === 'src/guarded.py').length, 0, 'clean guarded.py should have 0 leads');
  assert.equal(hits.filter((h) => h.rule === 'arw.struct.nullable-callee-unchecked').length, 1, 'safe != null must not fire');
  assert.equal(hits.filter((h) => h.rule === 'arw.struct.unused-private-method').length, 1, 'usedHelper must not fire');
  assert.equal(hits.filter((h) => h.rule === 'arw.struct.falsy-zero-get').length, 1, 'is not None must not fire');
  assert.equal(hits.filter((h) => h.rule === 'arw.struct.undeclared-serializer-key').length, 1, 'declared key "type" must not fire');

  // End-to-end integration: collectStatic -> assignLeads.
  const statics = collectStatic({
    repo: 'acme/demo',
    checkout: r.dir,
    base: r.base,
    head: r.head,
    changed: r.changed,
    reviewable: ['src/Perms.java', 'src/validator.py', 'src/guarded.py'],
    parsed: r.parsed,
    local: true,
    repoCfg: {},
    callees,
  });
  const structRec = statics.linters.find((l) => l.tool === 'structural');
  assert.ok(structRec && structRec.hits.length >= 7);
  // Reproduce mixed providers even when no external linter is installed.
  const sample = structRec.hits.find(h => h.on_added_line && h.path === 'src/validator.py');
  assert.ok(sample);
  statics.linters.unshift({tool:'example-linter', hits:[{ ...sample, rule:'example.check' }]});
  const units = [
    { id: 'B1', kind: 'business', roles: ['technical'], covers: ['file:src/Perms.java', 'file:src/validator.py'] },
  ];
  assignLeads(units, statics);
  const structural = units[0].leads.filter(l => l.tool === 'structural');
  const site = ({rule, path, line}) => [rule, path, line];
  assert.ok(structural.length >= 7);
  assert.deepEqual(structural.map(site), structRec.hits.map(site));
  assert.deepEqual(units[0].leads.filter(l => l.tool === 'example-linter').map(site),
    [['example.check', sample.path, sample.line]]);

  // Opt-out via ARW_STRUCTURAL_LEADS=off.
  const disabled = scanStructuralLeads({
    checkout: r.dir,
    head: r.head,
    parsed: r.parsed,
    files: ['src/Perms.java'],
    callees,
    env: { ARW_STRUCTURAL_LEADS: 'off' },
  });
  assert.deepEqual(disabled, []);
});
