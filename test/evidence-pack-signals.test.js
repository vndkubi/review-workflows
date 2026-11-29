'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { tmpDir, sh, write } = require('./helpers');
const git = require('../src/lib/git');
const { parsePatch } = require('../src/lib/patch');
const { buildEvidencePack, LIMITS } = require('../src/lib/evidence-pack');

test('boundary signals are capped per file so late files in a large PR keep their risk signals', () => {
  const dir = tmpDir('arw-signals-');
  sh(dir, ['init', '-q', '-b', 'main']);
  write(dir, 'a_noisy.py', 'x = 1\n');
  write(dir, 'z_late.py', 'y = 1\n');
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'base']);
  const base = sh(dir, ['rev-parse', 'HEAD']);

  // First file has 40 added boundary lines (> old global cap of 30).
  const noisyLines = Array.from({ length: 40 }, (_, i) => `requests.get(f"https://api.example.com/{i}")`).join('\n') + '\n';
  write(dir, 'a_noisy.py', noisyLines);
  // Last file alphabetically has 3 critical boundary lines.
  write(dir, 'z_late.py', 'cursor.execute("SELECT 1")\n@login_required\ndef pay():\n    return transaction.atomic()\n');
  sh(dir, ['commit', '-q', '-am', 'add signals']);
  const head = sh(dir, ['rev-parse', 'HEAD']);

  const changed = git.changedFiles(dir, base, head);
  const parsed = parsePatch(git.diffPatch(dir, base, head));
  const pack = buildEvidencePack({ cwd: dir, base, head, changed, parsed });

  const noisyCount = pack.signals.filter((s) => s.path === 'a_noisy.py').length;
  const lateSignals = pack.signals.filter((s) => s.path === 'z_late.py');
  assert.equal(noisyCount, LIMITS.signalsPerFile, 'noisy file is capped at signalsPerFile');
  assert.equal(lateSignals.length, 3, 'late file retains all 3 of its boundary signals');
  assert.equal(pack.signals_truncated, true);
  assert.match(pack.text, /truncated at 10\/file/);
});
