'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');
const { samePath } = require('../../src/lib/util');
const marker = '# managed-by: arw-offline-pre-commit';

function hookExit(result, strict) {
  if (!strict) return 0;
  const count = result.summary?.actionable_leads_total;
  if (count != null) return count > 0 ? 1 : 0;
  const { leadTier } = require('../../src/lib/offline-check');
  return (result.leads || []).some(l => leadTier(l) === 'actionable') ? 1 : 0;
}

function manage(repo, install) {
  const cwd = fs.realpathSync.native(repo);
  const git = (...args) => spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  const top = git('rev-parse', '--show-toplevel');
  const gitDir = path.join(cwd, '.git');
  const actual = git('rev-parse', '--absolute-git-dir');
  if (top.status !== 0 || actual.status !== 0 || !fs.lstatSync(gitDir, { throwIfNoEntry: false })?.isDirectory()
      || !samePath(top.stdout.trim(), cwd) || !samePath(actual.stdout.trim(), gitDir)
      || process.env.GIT_COMMON_DIR || fs.existsSync(path.join(gitDir, 'commondir'))) {
    throw new Error('Expected a standalone Git worktree root with a local .git directory');
  }
  if (git('config', '--get', 'core.hooksPath').status !== 1) {
    throw new Error('Refusing to manage hooks with core.hooksPath override or unreadable config');
  }
  const hooks = path.join(gitDir, 'hooks');
  if (!fs.existsSync(hooks) && install) fs.mkdirSync(hooks);
  if (!fs.lstatSync(hooks, { throwIfNoEntry: false })?.isDirectory()) throw new Error('Unsafe or absent hooks directory');
  const file = path.join(hooks, 'pre-commit');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat) {
    if (!stat.isFile() || fs.readFileSync(file, 'utf8').split('\n')[1] !== marker) {
      throw new Error('Refusing to overwrite or remove an unmanaged pre-commit hook');
    }
    if (!install) fs.unlinkSync(file);
    return;
  }
  if (!install) return;
  const script = __filename.split(path.sep).join('/').replaceAll("'", "'\\''");
  fs.writeFileSync(file, "#!/bin/sh\n" + marker + "\nexec node '" + script + "' --run\n",
    { flag: 'wx', mode: 0o755 });
}

function main() {
  const { values: a } = parseArgs({ options: {
    run: { type: 'boolean' }, install: { type: 'boolean' }, uninstall: { type: 'boolean' },
    strict: { type: 'boolean' }, repo: { type: 'string' },
  } });
  if ([a.run, a.install, a.uninstall].filter(Boolean).length !== 1 || (a.strict && !a.run) || (a.run && a.repo !== undefined)) {
    throw new Error('Usage: --run [--strict] | --install [--repo DIR] | --uninstall [--repo DIR]');
  }
  if (!a.run) {
    manage(a.repo ?? '.', a.install);
    return 0;
  }
  try {
    // Same staged checker and formatter as the CLI. Keep the decision on structured data.
    const { runOfflineCheck, renderSummary } = require('../../src/lib/offline-check');
    const result = runOfflineCheck({ dir: '.', mode: 'staged' });
    process.stdout.write(renderSummary(result));
    return hookExit(result, a.strict || process.env.ARW_PRECOMMIT_STRICT === '1');
  } catch (error) {
    console.error('Offline check unavailable: ' + error.message);
    return 0;
  }
}
if (require.main === module) {
  try { process.exitCode = main(); }
  catch (error) { console.error(error.message); process.exitCode = 2; }
}
module.exports = { hookExit };
