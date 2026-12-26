'use strict';

// Only for the trusted ARW checkout. Git's attributes and clean filters define
// the publishable bytes. Neither review workers nor reviewed repos run here.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { git, boundedRead, readBlobs } = require('../../src/lib/git');
const { sha256 } = require('../../src/lib/util');

function check(ok, reason) {
  if (!ok) throw new Error('G20 ' + reason);
}

// Mirrors scripts/hooks/pre-commit.js even when hooks are not installed.
function privatePath(file) {
  if (/^docs\/autonomous\//i.test(file)) return true;
  return /^(?:Sổ tay làm việc với AI\.md$|\.claude\/(?!(?:skills|agents)\/)|(?:runs|wt|evals|_study)\/|\.env$|config\/(?:(?:repos|mcp)\.json$|projects\/))/iu.test(file.normalize('NFC'));
}

const oid = value => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);

function gitAdapter(cwd) {
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
    check(!process.env[key], 'unset ' + key + ' before starting the controller');
  }
  const run = (...args) => git(cwd, ['--no-replace-objects', ...args]).trim();
  check(run('rev-parse', '--show-prefix') === '', 'use the repository root');
  const branch = () => run('symbolic-ref', '--short', 'HEAD');
  const head = () => run('rev-parse', '--verify', 'HEAD');
  // Match freeze.toolDigest's directory traversal, even for an uncommitted
  // tree. Git sorts a directory as "dir/" while readdir sorts "dir".
  function runtimeDigest(tree) {
    check(oid(tree),'invalid runtime tree');
    const paths=run('ls-tree','-r','-z','--name-only',tree,'--','src/lib','src/cli')
      .split('\0').filter(p=>/\.(js|java)$/.test(p));
    check(paths.every(p=>!/[\r\n]/.test(p)),'unsupported source path');
    paths.sort((a,b)=>{
      const left=a.split('/'),right=b.split('/');
      if (left[1]!==right[1]) return left[1]==='lib' ? -1 : 1;
      for (let k=2;k<left.length;k++) {
        if (left[k]!==right[k]) return left[k]<right[k] ? -1 : 1;
      }
      return 0;
    });
    const blobs=readBlobs(cwd,tree,paths);
    check(blobs.size===paths.length,'missing runtime sources');
    return sha256(paths.map(p=>p.slice(4)+'\0'+sha256(blobs.get(p))).join('\n'));
  }
  function origin() {
    if (!run('remote').split(/\r?\n/).includes('origin')) return '';
    const url = run('remote', 'get-url', '--push', '--all', 'origin');
    check(url && !/[\r\n]|^-|^https?:\/\/[^/]*@/i.test(url), 'need one origin without embedded credentials');
    return url;
  }

  function snapshot() {
    const parent = head();
    const committedTree = run('rev-parse', parent + '^{tree}');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arw-index-'));
    try {
      // write-tree may update cache-tree extensions. Use a copy even for the
      // staged tree. Then rebuild from HEAD to avoid trusting index stat bits.
      const index = path.join(dir, 'index');
      fs.copyFileSync(path.resolve(cwd, run('rev-parse', '--git-path', 'index')), index);
      const temp = (args, input) => execFileSync('git', ['--no-replace-objects', '--literal-pathspecs', ...args], {
        cwd, input, env: { ...process.env, GIT_INDEX_FILE: index, GIT_TERMINAL_PROMPT: '0' },
        windowsHide: true, stdio: 'pipe', maxBuffer: 256 * 1024 * 1024, encoding: 'utf8',
      }).trimEnd();
      function checkedTree() {
        const entries = temp(['ls-files', '--stage', '-z']).split('\0').filter(Boolean);
        for (const item of entries) {
          check(/^100(?:644|755) [a-f0-9]+ 0\t/.test(item), 'need ordinary files and a resolved index');
          check(!privatePath(item.slice(item.indexOf('\t') + 1)), 'private file in index');
        }
        return temp(['write-tree']);
      }
      const staged = checkedTree();
      temp(['read-tree', parent]);
      const added = temp(['ls-files', '--others', '--exclude-standard', '-z']).split('\0')
        .filter(file => file && !privatePath(file));
      temp(['add', '-u', '--', '.']);
      if (added.length) temp(['add', '--pathspec-from-file=-', '--pathspec-file-nul'], added.join('\0') + '\0');
      const tree = checkedTree();
      const result = { head: parent, committedTree, tree, staged, branch: branch(), remote: origin() };
      check(parent === head(), 'HEAD changed during snapshot');
      return result;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  function verifyCommit(sha, parent, tree) {
    check([sha, parent, tree].every(oid), 'missing commit, parent or tree');
    check(run('show', '-s', '--format=%T %P', sha) === tree + ' ' + parent,
      'committed tree or parent differs from approved scope');
  }
  function commit(message, tree, parent) {
    const now = snapshot();
    check(now.branch === 'main' && now.head === parent && now.staged === tree &&
      now.tree === tree && tree !== now.committedTree, 'recheck candidate, staged content and main before commit');
    run('commit', '-m', message);
    const sha = head();
    verifyCommit(sha, parent, tree);
    return sha;
  }
  function remoteHead(remote) {
    check(remote && remote === origin(), 'origin changed');
    const refs = boundedRead(Date.now() + 60000, () => run('ls-remote', '--exit-code', '--refs', remote, 'refs/heads/main'));
    const [sha, ref] = refs.split('\t');
    check(oid(sha) && ref === 'refs/heads/main', 'unknown remote SHA');
    return sha;
  }
  function push(sha, remote) {
    const now = snapshot();
    check(remote && now.remote === remote && now.branch === 'main' && now.head === sha &&
      now.tree === now.committedTree && now.staged === now.tree, 'recheck remote, main and committed content before push');
    run('push', '--no-follow-tags', '--recurse-submodules=no', remote, sha + ':refs/heads/main');
  }
  function changedPaths(parent,tree) {
    check(oid(parent)&&oid(tree),'invalid path comparison');
    return git(cwd,['--no-replace-objects','diff','--no-ext-diff','--no-renames','--name-only','-z',parent,tree,'--'])
      .split('\0').filter(Boolean);
  }
  // Read only committed knowledge from the trusted parent, never candidate prose.
  function knowledge(parent=head(),opportunity) {
    check(oid(parent),'invalid knowledge revision');
    const files=['docs/product/README.md','docs/product/PRODUCT_VISION.md','docs/product/PRODUCT_STRATEGY.md',
      'docs/product/PRODUCT_PRINCIPLES.md','docs/product/ROADMAP.md','docs/product/CAPABILITY_MAP.md',
      'docs/product/PRODUCT_METRICS.md','docs/product/QUALITY_MODEL.md','docs/product/UX_PRINCIPLES.md',
      'docs/research/INDEX.md'];
    const refs=run('ls-tree','-r','--name-only','-z',parent,'--',...files).split('\0');
    check(files.every(f=>refs.includes(f)),'PRODUCT_MEMORY_NOT_PINNED');
    if(opportunity) {
      const roadmap=run('cat-file','blob',parent+':docs/product/ROADMAP.md');
      check(roadmap.split('\n').some(line=>line.startsWith('| '+opportunity+' ')),'UNKNOWN_ROADMAP_OPPORTUNITY');
    }
    return run('rev-parse',parent+':docs/product',parent+':docs/research').split('\n');
  }
  return { snapshot, runtimeDigest, verifyCommit, commit, push, remoteHead, changedPaths, knowledge };
}

module.exports = { gitAdapter };
