'use strict';
// `arw project onboard`: recon (no model), questions only the code cannot
// answer, a verify loop that runs commands on the host after a person
// agrees, a synthesis the runtime validates (sources exist, size, parse), and
// a human gate before anything is written. No model call: a scripted
// executor and a mock runner stand in; the questions go to a mock io.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, sh, write, makeRepo, scriptedExecutor } = require('./helpers');

process.env.ARW_RUNS_DIR = tmpDir('arw-onboard-runs-');
const CFG = tmpDir('arw-onboard-cfg-');
process.env.ARW_REPOS_FILE = path.join(CFG, 'repos.json');
process.env.ARW_PROJECTS_DIR = path.join(CFG, 'projects');

const onboard = require('../src/lib/onboard');
const project = require('../src/lib/project-policy');
const settings = require('../src/lib/settings');
const { resolveRelated } = require('../src/lib/related');
const { samePath } = require('../src/lib/util');

function resetConfig() {
  fs.rmSync(process.env.ARW_REPOS_FILE, { force: true });
  fs.rmSync(process.env.ARW_PROJECTS_DIR, { recursive: true, force: true });
  fs.rmSync(path.join(process.env.ARW_RUNS_DIR, 'onboard'), { recursive: true, force: true });
}

// ---------- fixtures ----------
const PARENT = '<parent><groupId>com.acme</groupId><artifactId>shop-parent</artifactId><version>1.0</version><relativePath>../pom.xml</relativePath></parent>';
const dep = (g, a, v) => `<dependency><groupId>${g}</groupId><artifactId>${a}</artifactId><version>${v}</version></dependency>`;
const PRICING = 'package com.acme.core;\n\npublic class Pricing {\n    public int total(int a, int b) {\n        return a + b;\n    }\n}\n';
const CONTROLLER = 'package com.acme.api;\n\nimport org.springframework.web.bind.annotation.GetMapping;\nimport org.springframework.web.bind.annotation.RestController;\nimport org.springframework.web.client.RestTemplate;\n\n@RestController\npublic class QuoteController {\n    private final RestTemplate http = new RestTemplate();\n\n    @GetMapping("/quote")\n    public String quote() {\n        return http.getForObject("http://pricing/price", String.class);\n    }\n}\n';
const CI = 'name: ci\non: [push]\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: mvn -B verify\n        env:\n          NEXUS: ${{ secrets.NEXUS_TOKEN }}\n';

function mavenRepo() {
  const dir = tmpDir('arw-onb-mvn-');
  sh(dir, ['init', '-q', '-b', 'main']);
  write(dir, 'pom.xml', '<project>\n  <modelVersion>4.0.0</modelVersion>\n  <groupId>com.acme</groupId>\n  <artifactId>shop-parent</artifactId>\n  <version>1.0</version>\n  <packaging>pom</packaging>\n  <modules>\n    <module>core</module>\n    <module>api</module>\n  </modules>\n  <properties><maven.compiler.release>17</maven.compiler.release></properties>\n</project>\n');
  write(dir, 'core/pom.xml', `<project>\n  <modelVersion>4.0.0</modelVersion>\n  ${PARENT}\n  <artifactId>shop-core</artifactId>\n</project>\n`);
  write(dir, 'api/pom.xml', `<project>\n  <modelVersion>4.0.0</modelVersion>\n  ${PARENT}\n  <artifactId>shop-api</artifactId>\n  <dependencies>\n    ${dep('com.acme', 'shop-core', '1.0')}\n    ${dep('com.acme', 'acme-common', '1.2.0')}\n    ${dep('org.springframework', 'spring-web', '6.0.0')}\n  </dependencies>\n</project>\n`);
  write(dir, 'core/src/main/java/com/acme/core/Pricing.java', PRICING);
  write(dir, 'api/src/main/java/com/acme/api/QuoteController.java', CONTROLLER);
  write(dir, '.github/workflows/ci.yml', CI);
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'shop']);
  return dir;
}

function commonRepo() {
  const dir = tmpDir('arw-onb-common-');
  sh(dir, ['init', '-q', '-b', 'main']);
  write(dir, 'pom.xml', '<project>\n  <modelVersion>4.0.0</modelVersion>\n  <groupId>com.acme</groupId>\n  <artifactId>acme-common</artifactId>\n  <version>1.2.0</version>\n</project>\n');
  write(dir, 'src/main/java/com/acme/common/Money.java', 'package com.acme.common;\n\npublic class Money {\n}\n');
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'common']);
  return dir;
}

function pythonRepo() {
  const dir = tmpDir('arw-onb-py-');
  sh(dir, ['init', '-q', '-b', 'main']);
  write(dir, 'pyproject.toml', '[project]\nname = "billing"\ndependencies = [\n  "requests>=2",\n  "shared-lib @ git+https://github.com/acme/shared-lib.git@v1",\n]\n\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n');
  write(dir, 'requirements.txt', 'requests\n-e git+https://github.com/acme/other-lib.git#egg=other-lib\n');
  write(dir, 'billing/fees.py', 'import requests\n\n\ndef rate(code):\n    return requests.get("https://rates.example/" + code).json()\n');
  write(dir, 'tests/test_fees.py', 'from billing.fees import rate\n\n\ndef test_rate():\n    assert rate\n');
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'billing']);
  return dir;
}

// A mock io: answers by question id (a value, or a function called each time).
function makeIo(answers = {}, confirms = {}) {
  const asked = [];
  const printed = [];
  const pick = (table, id, def) => {
    const a = table[id];
    const v = typeof a === 'function' ? a() : a;
    return v === undefined ? def : v;
  };
  return {
    asked,
    printed,
    async ask(question, def = '', { id = null } = {}) {
      asked.push({ id, question });
      return pick(answers, id, def);
    },
    async confirm(question, def = false, { id = null } = {}) {
      asked.push({ id, question });
      return pick(confirms, id, def);
    },
    print(text) {
      printed.push(String(text));
    },
  };
}

const seq = (...values) => () => values.shift();

// A runner that records what it was given and answers per call.
function makeRunner(answer = () => ({ exit_code: 0, log: 'BUILD SUCCESS\n' })) {
  const calls = [];
  const runner = async (opts) => {
    calls.push({ command: opts.command, cwd: opts.cwd, env: opts.env, timeoutMs: opts.timeoutMs });
    const a = answer(calls.length, opts);
    fs.writeFileSync(opts.logFile, `$ ${opts.command}\n${a.log || ''}`);
    return { exit_code: a.exit_code, elapsed_ms: 1 };
  };
  runner.calls = calls;
  return runner;
}

const step = (o) => JSON.stringify({ diagnosis: '', scope_note: '', ...o });
const MODELS = { plan: 'luna', effort: null };

function workDir(label) {
  return tmpDir(`arw-onb-${label}-`);
}

// ---------- recon ----------
test('recon reads a Maven multi-module repository: modules, internal dependency candidates, CI and API surfaces', async () => {
  const dir = mavenRepo();
  const r = await onboard.reconRepo({ checkout: dir, name: 'acme/shop' });
  assert.ok(r.build_systems.includes('maven'));
  assert.deepEqual(r.modules.map((m) => m.path).sort(), ['.', 'api', 'core']);
  assert.ok(r.modules.find((m) => m.path === 'api').artifact === 'com.acme:shop-api');
  // com.acme:acme-common is not built here and shares the group: a candidate.
  // shop-core is a module of this repository, spring-web is third party.
  assert.deepEqual(r.internal_candidates.map((c) => c.coordinate), ['com.acme:acme-common']);
  assert.match(r.internal_candidates[0].evidence, /^api\/pom\.xml:\d+$/);
  assert.ok(r.ci.some((c) => c.command === 'mvn -B verify' && c.path === '.github/workflows/ci.yml'));
  assert.deepEqual(r.ci_vars, ['NEXUS_TOKEN']);
  assert.ok(r.surfaces.inbound.some((s) => s.path === 'api/src/main/java/com/acme/api/QuoteController.java' && /GetMapping/.test(s.text)));
  assert.ok(r.surfaces.outbound.some((s) => s.path === 'api/src/main/java/com/acme/api/QuoteController.java' && /RestTemplate/.test(s.text)));
  assert.match(r.head, /^[0-9a-f]{40}$/);
});

test('recon reads a Python repository: build file, VCS dependencies, tests and outbound HTTP', async () => {
  const dir = pythonRepo();
  const r = await onboard.reconRepo({ checkout: dir, name: 'acme/billing' });
  assert.ok(r.build_systems.includes('python'));
  assert.deepEqual(r.internal_candidates.map((c) => c.coordinate).sort(), ['other-lib', 'shared-lib']);
  assert.ok(r.tests.files >= 1 && r.tests.samples.includes('tests/test_fees.py'));
  assert.ok(r.surfaces.outbound.some((s) => s.path === 'billing/fees.py'));
  assert.deepEqual(r.ci, []);
});

test('recon of a repository with no build file says so instead of guessing', async () => {
  const repo = makeRepo();
  const r = await onboard.reconRepo({ checkout: repo.dir, name: 'acme/plain' });
  assert.deepEqual(r.build_systems, []);
  assert.deepEqual(r.internal_candidates, []);
});

// ---------- questions ----------
test('the user is asked only what the code cannot say: upstream sources, downstream clients, flags, variable names', async () => {
  const dir = mavenRepo();
  const common = commonRepo();
  const web = makeRepo().dir;
  sh(web, ['tag', 'v1']);
  const recon = await onboard.reconRepo({ checkout: dir, name: 'acme/shop' });
  const io = makeIo(
    { 'upstream-path:com.acme:acme-common': common, 'upstream-name:com.acme:acme-common': 'acme/common', 'downstream-path': seq(web, ''), 'downstream-name': 'acme/web', 'downstream-refs': 'HEAD, v1', 'build-flags': '-Pci', 'env-names': 'MAVEN_OPTS, NEXUS_TOKEN' },
    { 'upstream-build:com.acme:acme-common': true },
  );
  const ctx = await onboard.collectUserContext({ recon, name: 'acme/shop', io });
  assert.equal(ctx.upstream.length, 1);
  assert.deepEqual({ name: ctx.upstream[0].name, build_from_source: ctx.upstream[0].build_from_source }, { name: 'acme/common', build_from_source: true });
  assert.ok(samePath(ctx.upstream[0].checkout, common));
  assert.deepEqual(ctx.downstream.map((d) => [d.name, d.refs]), [['acme/web', ['HEAD', 'v1']]]);
  assert.equal(ctx.build_flags, '-Pci');
  assert.deepEqual(ctx.env_names, ['MAVEN_OPTS'], 'a credential-looking name is never passed to a build');
  assert.ok(io.printed.some((t) => /NEXUS_TOKEN/.test(t) && /not passed/.test(t)));
  // evidence-driven: the one candidate had a question; nothing was asked about spring-web
  assert.ok(!io.asked.some((q) => /spring-web/.test(q.question)));

  // a repository with no suspected dependency and no CI variables: only the downstream question
  const plain = makeRepo().dir;
  const io2 = makeIo();
  const ctx2 = await onboard.collectUserContext({ recon: await onboard.reconRepo({ checkout: plain, name: 'acme/plain' }), name: 'acme/plain', io: io2 });
  assert.deepEqual(io2.asked.map((q) => q.id), ['downstream-path']);
  assert.deepEqual([ctx2.upstream, ctx2.downstream], [[], []]);
});

// ---------- verify loop ----------
test('verify loop: a failed build goes back to the model as a trimmed error, the model asks, the user answers, the next command passes', async () => {
  const repo = makeRepo();
  const recon = await onboard.reconRepo({ checkout: repo.dir, name: 'acme/shop' });
  const noise = Array.from({ length: 4000 }, (_, i) => `[INFO] noise line ${i} with some padding to make the log long`).join('\n');
  const failure = `${noise}\n[ERROR] COMPILATION ERROR : cannot find symbol Foo\n[ERROR] BUILD FAILURE\n[INFO] tail-marker\n`;
  const runner = makeRunner((n) => (n === 1 ? { exit_code: 1, log: failure } : { exit_code: 0, log: 'BUILD SUCCESS\n' }));
  const prompts = [];
  const executor = scriptedExecutor((prompt) => {
    prompts.push(prompt);
    if (prompts.length === 1) return step({ status: 'run', command: 'mvn -B test' });
    if (prompts.length === 2) return step({ status: 'ask_user', diagnosis: 'a profile is probably missing', questions: [{ id: 'profile', question: 'Which profile does CI build with?', default_answer: '', why: 'the compile failed on a symbol a profile adds' }] });
    return step({ status: 'run', command: 'mvn -B -Pci test' });
  });
  const io = makeIo({ 'verify-q:profile': 'ci' });
  const res = await onboard.verifyRunLoop({ name: 'acme/shop', checkout: repo.dir, recon, ctx: {}, runDir: workDir('verify'), executor, models: MODELS, io, runner, yesRun: true });
  assert.equal(res.status, 'VERIFIED');
  assert.equal(res.test_command, 'mvn -B -Pci test');
  assert.equal(runner.calls.length, 2);
  assert.equal(res.rounds.length, 2);
  assert.match(prompts[1], /\[ERROR\] COMPILATION ERROR : cannot find symbol Foo/);
  assert.match(prompts[1], /tail-marker/);
  assert.doesNotMatch(prompts[1], /noise line 100 /, 'the long log is cut to its error lines and tail');
  assert.ok(res.rounds[0].summary.length <= 4096, 'the summary is at most 4 KB');
  assert.match(prompts[2], /Which profile does CI build with\?/);
  assert.match(prompts[2], /ci/);
  assert.ok(io.asked.some((q) => q.id === 'verify-q:profile'));
});

test('verify loop: the person decides each command: run, edit, skip or quit; an edited command is checked too', async () => {
  const repo = makeRepo();
  const recon = await onboard.reconRepo({ checkout: repo.dir, name: 'acme/shop' });
  const proposing = (command) => scriptedExecutor(() => step({ status: 'run', command }));
  const base = { name: 'acme/shop', checkout: repo.dir, recon, ctx: {}, models: MODELS };

  // edit: the edited command runs, the proposed one does not
  let runner = makeRunner();
  let io = makeIo({ 'run-confirm': 'e', 'edit-command': 'mvn -B -q test' });
  let res = await onboard.verifyRunLoop({ ...base, runDir: workDir('v-edit'), executor: proposing('mvn -B test'), io, runner });
  assert.equal(res.status, 'VERIFIED');
  assert.deepEqual(runner.calls.map((c) => c.command), ['mvn -B -q test']);
  assert.match(io.asked.find((q) => q.id === 'run-confirm').question, /\[Y\] run \/ \[e\] edit \/ \[s\] skip \/ \[q\] quit/);

  // a refused edit asks again; skip ends the loop with SKIPPED and runs nothing
  runner = makeRunner();
  io = makeIo({ 'run-confirm': seq('e', 's'), 'edit-command': 'rm -rf target' });
  res = await onboard.verifyRunLoop({ ...base, runDir: workDir('v-skip'), executor: proposing('mvn -B test'), io, runner });
  assert.equal(res.status, 'SKIPPED');
  assert.equal(runner.calls.length, 0);
  assert.ok(io.printed.some((t) => /not run: .*delete/.test(t)));

  // quit aborts the whole onboarding
  io = makeIo({ 'run-confirm': 'q' });
  await assert.rejects(onboard.verifyRunLoop({ ...base, runDir: workDir('v-quit'), executor: proposing('mvn -B test'), io, runner: makeRunner() }), (err) => err.code === 'ONBOARD_ABORTED');
});

test('verify loop: a command with shell chaining or a destructive word is rejected by the validator and the model repairs it', async () => {
  const repo = makeRepo();
  const recon = await onboard.reconRepo({ checkout: repo.dir, name: 'acme/shop' });
  const prompts = [];
  const executor = scriptedExecutor((prompt) => {
    prompts.push(prompt);
    return prompts.length === 1 ? step({ status: 'run', command: 'mvn -B test && rm -rf /' }) : step({ status: 'run', command: 'mvn -B test' });
  });
  const runner = makeRunner();
  const res = await onboard.verifyRunLoop({ name: 'acme/shop', checkout: repo.dir, recon, ctx: {}, runDir: workDir('v-bad'), executor, models: MODELS, io: makeIo(), runner, yesRun: true });
  assert.equal(res.status, 'VERIFIED');
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /one command only|single command/i);
  assert.deepEqual(runner.calls.map((c) => c.command), ['mvn -B test']);
});

test('verify loop: a command that changes a tracked file is not a verification', async () => {
  const repo = makeRepo();
  const recon = await onboard.reconRepo({ checkout: repo.dir, name: 'acme/shop' });
  const prompts = [];
  const executor = scriptedExecutor((prompt) => {
    prompts.push(prompt);
    return prompts.length === 1 ? step({ status: 'run', command: 'mvn -B test' }) : step({ status: 'skip', diagnosis: 'every command I know changes the checkout' });
  });
  const runner = makeRunner((n, opts) => {
    fs.appendFileSync(path.join(opts.cwd, 'billing/fees.py'), '# touched by the build\n');
    return { exit_code: 0, log: 'BUILD SUCCESS\n' };
  });
  const res = await onboard.verifyRunLoop({ name: 'acme/shop', checkout: repo.dir, recon, ctx: {}, runDir: workDir('v-dirty'), executor, models: MODELS, io: makeIo(), runner, yesRun: true });
  assert.equal(res.status, 'SKIPPED');
  assert.match(prompts[1], /changed tracked files: billing\/fees\.py/);
  assert.equal(res.rounds[0].tree_changed[0], 'billing/fees.py');
  sh(repo.dir, ['checkout', '--', 'billing/fees.py']);
});

test('verify loop: at most four commands are run, then the status is UNVERIFIED, never a pass', async () => {
  const repo = makeRepo();
  const recon = await onboard.reconRepo({ checkout: repo.dir, name: 'acme/shop' });
  const executor = scriptedExecutor((prompt, o, i) => step({ status: 'run', command: `mvn -B test -Dtry=${i}` }));
  const runner = makeRunner(() => ({ exit_code: 1, log: '[ERROR] BUILD FAILURE\n' }));
  const res = await onboard.verifyRunLoop({ name: 'acme/shop', checkout: repo.dir, recon, ctx: {}, runDir: workDir('v-cap'), executor, models: MODELS, io: makeIo(), runner, yesRun: true });
  assert.equal(res.status, 'UNVERIFIED');
  assert.equal(runner.calls.length, 4);
  assert.equal(res.test_command, null);
});

test('verify loop: --skip-verify makes no model call and runs nothing', async () => {
  const repo = makeRepo();
  const executor = scriptedExecutor(() => step({ status: 'run', command: 'x' }));
  const runner = makeRunner();
  const res = await onboard.verifyRunLoop({ name: 'acme/shop', checkout: repo.dir, recon: {}, ctx: {}, runDir: workDir('v-nover'), executor, models: MODELS, io: makeIo(), runner, skipVerify: true });
  assert.equal(res.status, 'SKIPPED');
  assert.equal(executor.calls.length + runner.calls.length, 0);
});

test('host env sanitization: the runner is given no GitHub, Jira, OpenAI or Codex credentials, and a chosen variable only when it is not one', async () => {
  const repo = makeRepo();
  const recon = await onboard.reconRepo({ checkout: repo.dir, name: 'acme/shop' });
  const secrets = { GH_TOKEN: 'gh-secret', GITHUB_TOKEN: 'gh-secret2', JIRA_API_TOKEN: 'jira-secret', JIRA_URL: 'https://jira', OPENAI_API_KEY: 'sk-secret', CODEX_API_KEY: 'cx-secret', COPILOT_GITHUB_TOKEN: 'cp-secret', ARW_ONB_PLAIN: 'visible', MAVEN_OPTS: '-Xmx1g' };
  const saved = Object.fromEntries(Object.keys(secrets).map((k) => [k, process.env[k]]));
  Object.assign(process.env, secrets);
  try {
    const runner = makeRunner();
    const executor = scriptedExecutor(() => step({ status: 'run', command: 'mvn -B test' }));
    await onboard.verifyRunLoop({ name: 'acme/shop', checkout: repo.dir, recon, ctx: { env_names: ['MAVEN_OPTS', 'GH_TOKEN'] }, runDir: workDir('v-env'), executor, models: MODELS, io: makeIo(), runner, yesRun: true });
    const env = runner.calls[0].env;
    const keys = Object.keys(env).map((k) => k.toUpperCase());
    for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'JIRA_API_TOKEN', 'JIRA_URL', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'COPILOT_GITHUB_TOKEN']) assert.ok(!keys.includes(k), `${k} must not reach the runner`);
    assert.ok(keys.includes('PATH'), 'the rest of the environment is kept');
    assert.equal(env.ARW_ONB_PLAIN, 'visible');
    assert.equal(env.MAVEN_OPTS, '-Xmx1g', 'a variable the user named is passed');
    assert.ok(!JSON.stringify(executor.calls).includes('gh-secret'), 'no secret reaches a prompt either');
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

// ---------- synthesis ----------
const ORDER = 'src/main/java/com/acme/OrderService.java';
const goodSynthesis = () => ({
  profile: {
    summary: 'Order pricing: a member discount over a threshold.',
    modules: [{ name: 'orders', role: 'computes the member discount', source: `${ORDER}:12` }],
    flows: [{ text: 'a quote subtracts the discount from the total', source: 'src/main/java/com/acme/CheckoutController.java:8' }],
    invariants: [{ text: 'the discount applies only above the threshold', source: `${ORDER}:12` }],
    hot_spots: [],
  },
  viewpoints: [{ id: 'PRJ-DSC-1', text: 'The member discount threshold comparison stays strict: exactly 1,000,000 gets no discount.', source: `${ORDER}:12`, paths: ['src/**/OrderService.java'], lines: '/compareTo|THRESHOLD/' }],
  static_commands: [{ name: 'node-check', command: 'node --check {files}' }, { name: 'nothing', command: 'definitely-not-installed-xyz {files}' }],
});

test('synthesis: schema, size, checklist parse and fabricated sources are rejected with exact errors, then a valid answer is kept', async () => {
  const repo = makeRepo();
  const recon = await onboard.reconRepo({ checkout: repo.dir, name: 'acme/shop' });
  const schemaBad = goodSynthesis();
  schemaBad.viewpoints[0].id = 'XYZ-1';
  const bad = goodSynthesis();
  bad.profile.modules[0].source = 'src/main/java/com/acme/Nope.java:3';
  bad.profile.flows = Array.from({ length: 200 }, (_, i) => ({ text: `flow ${i} of the order pipeline, written out at some length so the file grows`, source: `${ORDER}:12` }));
  bad.viewpoints.push({ id: 'PRJ-DSC-2', text: 'Broken regex', source: `${ORDER}:99`, paths: ['src/**'], lines: '/(/' });
  const answers = [schemaBad, bad, goodSynthesis()];
  const prompts = [];
  const executor = scriptedExecutor((prompt) => {
    prompts.push(prompt);
    return JSON.stringify(answers[prompts.length - 1]);
  });
  const res = await onboard.synthesizeArtifacts({ name: 'acme/shop', checkout: repo.dir, recon, ctx: {}, verification: { status: 'SKIPPED' }, runDir: workDir('synth'), executor, models: MODELS });
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(prompts.length, 3);
  assert.match(prompts[1], /\$\.viewpoints\[0\]\.id: must match \/\^PRJ-\[A-Z\]\+-\[0-9\]\+\$\//);
  assert.match(prompts[2], /src\/main\/java\/com\/acme\/Nope\.java:3: src\/main\/java\/com\/acme\/Nope\.java is not in HEAD/);
  assert.match(prompts[2], /src\/main\/java\/com\/acme\/OrderService\.java:99: src\/main\/java\/com\/acme\/OrderService\.java has 14 lines, not 99/);
  assert.match(prompts[2], /profile\.md is \d+ lines \(limit 150\)/);
  assert.match(prompts[2], /PRJ-DSC-2: bad lines regex/);

  const lines = res.profile_md.split('\n').length;
  assert.ok(lines <= 150 && Buffer.byteLength(res.profile_md) <= 6144);
  assert.equal(project.parseChecklist(res.checklist_md).errors.length, 0);
  assert.equal(project.parseChecklist(res.checklist_md).items.length, 1);
  assert.ok(project.verifySources(repo.dir, [`${ORDER}:12`]).ok);
  assert.deepEqual(res.static_commands.map((c) => c.name), ['node-check'], 'only a tool this host has is kept');
  assert.deepEqual(res.static_commands[0].command, ['node', '--check', '{files}']);
  assert.deepEqual(res.dropped_static.map((c) => c.name), ['nothing']);
});

test('synthesis prompt carries the shared CK ids so they are not restated, and the charter that calls the repository data', async () => {
  const repo = makeRepo();
  const recon = await onboard.reconRepo({ checkout: repo.dir, name: 'acme/shop' });
  const prompts = [];
  const executor = scriptedExecutor((prompt) => {
    prompts.push(prompt);
    return JSON.stringify(goodSynthesis());
  });
  await onboard.synthesizeArtifacts({ name: 'acme/shop', checkout: repo.dir, recon, ctx: {}, verification: { status: 'VERIFIED', test_command: 'mvn -B test' }, runDir: workDir('synth2'), executor, models: MODELS });
  assert.match(prompts[0], /ONBOARD JOB: synthesis/);
  assert.match(prompts[0], /CK-TX-1/);
  assert.match(prompts[0], /CK-NL-1/);
  assert.match(prompts[0], /untrusted DATA/);
  assert.match(prompts[0], /mvn -B test/);
});

// ---------- the whole flow, with the human gate ----------
function flowExecutor() {
  return scriptedExecutor((prompt) => {
    if (/ONBOARD JOB: verify/.test(prompt)) return step({ status: 'run', command: /PURPOSE: build/.test(prompt) ? 'mvn -B -q -DskipTests install' : 'mvn -B -q test' });
    return JSON.stringify({
      profile: {
        summary: 'A shop: pricing core and a quote API.',
        modules: [{ name: 'core', role: 'pricing', source: 'core/src/main/java/com/acme/core/Pricing.java:3' }, { name: 'api', role: 'quote endpoint', source: 'api/src/main/java/com/acme/api/QuoteController.java:8' }],
        flows: [{ text: 'GET /quote calls the pricing service', source: 'api/src/main/java/com/acme/api/QuoteController.java:13' }],
        invariants: [],
        hot_spots: [],
      },
      viewpoints: [{ id: 'PRJ-API-1', text: 'Every outbound call from the API module goes through the shared RestTemplate bean, never a new one per request.', source: 'api/src/main/java/com/acme/api/QuoteController.java:9', paths: ['api/**'], lines: '/new RestTemplate/' }],
    });
  });
}

function scenario({ related = true } = {}) {
  const main = mavenRepo();
  const common = commonRepo();
  const web = makeRepo().dir;
  sh(web, ['tag', 'v1']);
  const answers = related
    ? { 'upstream-path:com.acme:acme-common': common, 'upstream-name:com.acme:acme-common': 'acme/common', 'downstream-path': seq(web, ''), 'downstream-name': 'acme/web', 'downstream-refs': 'HEAD, v1', 'env-names': '' }
    : {};
  return { main, common, web, answers, confirms: related ? { 'upstream-build:com.acme:acme-common': true } : {} };
}

test('onboarding builds an upstream repository first, then verifies, and approval writes the repository entry and the project policy', async () => {
  resetConfig();
  const s = scenario();
  const runner = makeRunner();
  const io = makeIo(s.answers, { ...s.confirms, 'approve-write': true });
  const executor = flowExecutor();
  const res = await onboard.onboardProject({ target: s.main, name: 'acme/shop', io, runner, executor, models: MODELS, yesRun: true });
  assert.equal(res.status, 'WRITTEN');
  assert.equal(res.verification.status, 'VERIFIED');
  // upstream first
  assert.ok(samePath(runner.calls[0].cwd, s.common), 'the upstream is built before this repository');
  assert.equal(runner.calls[0].command, 'mvn -B -q -DskipTests install');
  assert.ok(samePath(runner.calls[1].cwd, s.main));
  assert.equal(runner.calls[1].command, 'mvn -B -q test');

  const repos = settings.readRepos();
  assert.deepEqual(Object.keys(repos).sort(), ['acme/common', 'acme/shop', 'acme/web']);
  const shop = repos['acme/shop'];
  assert.deepEqual(shop.related, [{ repo: 'acme/common', role: 'upstream' }, { repo: 'acme/web', role: 'downstream', refs: ['HEAD', 'v1'] }]);
  assert.deepEqual(shop.build_deps, ['acme/common']);
  assert.equal(shop.onboard.verification, 'VERIFIED');
  assert.equal(shop.onboard.verified_command, 'mvn -B -q test');
  assert.equal(shop.test_command, undefined, 'test_command is a repro template ({selector}, {junit}); a concrete command would replace the toolchain default');
  assert.equal(repos['acme/common'].onboard.verification, 'VERIFIED');

  const resolved = resolveRelated(shop.related, repos);
  assert.deepEqual(resolved.map((r) => [r.name, r.role, Boolean(r.error)]), [['acme/common', 'upstream', false], ['acme/web', 'downstream', false]]);
  assert.deepEqual(resolved[1].resolved_refs.map((r) => r.ref), ['HEAD', 'v1']);

  const check = project.checkProject('acme/shop', { checkout: s.main });
  assert.deepEqual([check.errors, check.warnings], [[], []]);
  assert.equal(check.items.length, 1);
  assert.match(fs.readFileSync(path.join(project.projectDir('acme/shop'), 'profile.md'), 'utf8'), /# acme\/shop/);
  // the preview named the status
  assert.ok(io.printed.some((t) => /VERIFIED/.test(t) && /profile\.md/.test(t) && /checklist\.md/.test(t)));
  // drafts and receipts live under runs/onboard/<slug>
  const runDir = res.runDir;
  assert.ok(runDir.includes(path.join('onboard', 'acme__shop')));
  for (const f of ['recon.json', 'profile.md', 'checklist.md', 'repo-entry.json']) assert.ok(fs.existsSync(path.join(runDir, f)), f);
});

test('--dry-run and a declined gate leave repos.json and config/projects untouched', async () => {
  for (const mode of ['dry-run', 'declined']) {
    resetConfig();
    const s = scenario({ related: false });
    const io = makeIo(s.answers, { 'approve-write': false });
    const res = await onboard.onboardProject({ target: s.main, name: 'acme/shop', io, runner: makeRunner(), executor: flowExecutor(), models: MODELS, yesRun: true, dryRun: mode === 'dry-run' });
    assert.equal(res.status, mode === 'dry-run' ? 'DRY_RUN' : 'DECLINED');
    assert.equal(fs.existsSync(process.env.ARW_REPOS_FILE), false, `${mode}: repos.json`);
    assert.equal(fs.existsSync(process.env.ARW_PROJECTS_DIR), false, `${mode}: config/projects`);
    assert.ok(fs.existsSync(path.join(res.runDir, 'profile.md')), `${mode}: the draft is kept for review`);
    assert.ok(io.printed.some((t) => /checklist\.md/.test(t)), `${mode}: the preview was shown`);
    if (mode === 'dry-run') assert.ok(!io.asked.some((q) => q.id === 'approve-write'), 'a dry run does not even ask');
  }
});

test('an existing project policy is not replaced without --force, and is refused before any model call', async () => {
  resetConfig();
  const s = scenario({ related: false });
  project.writeProject('acme/shop', { checklist: '# mine\n', profile: '# mine\n' });
  const executor = flowExecutor();
  await assert.rejects(onboard.onboardProject({ target: s.main, name: 'acme/shop', io: makeIo(s.answers, { 'approve-write': true }), runner: makeRunner(), executor, models: MODELS, yesRun: true }), /already has a project policy.*--force/s);
  assert.equal(executor.calls.length, 0);
  const res = await onboard.onboardProject({ target: s.main, name: 'acme/shop', io: makeIo(s.answers, { 'approve-write': true }), runner: makeRunner(), executor, models: MODELS, yesRun: true, force: true });
  assert.equal(res.status, 'WRITTEN');
  assert.match(fs.readFileSync(path.join(project.projectDir('acme/shop'), 'checklist.md'), 'utf8'), /PRJ-API-1/);
});

test('--skip-verify records SKIPPED; a repository already configured by name is found in repos.json', async () => {
  resetConfig();
  const s = scenario({ related: false });
  settings.upsertRepo('acme/shop', { checkout: s.main, remote: 'upstream' });
  const executor = flowExecutor();
  const res = await onboard.onboardProject({ target: 'acme/shop', io: makeIo(s.answers, { 'approve-write': true }), runner: makeRunner(), executor, models: MODELS, skipVerify: true });
  assert.equal(res.status, 'WRITTEN');
  assert.equal(res.verification.status, 'SKIPPED');
  assert.equal(executor.calls.filter((c) => /ONBOARD JOB: verify/.test(c.prompt)).length, 0);
  const shop = settings.readRepos()['acme/shop'];
  assert.equal(shop.remote, 'upstream', 'the fields it did not touch stay');
  assert.equal(shop.onboard.verification, 'SKIPPED');
  assert.equal(shop.onboard.verified_command, undefined);
});

// ---------- fixes found in a live smoke test ----------
const { PassThrough } = require('node:stream');
const { spawnSync } = require('node:child_process');

test('terminal io: piped lines survive an async gap and EOF; only an empty queue after EOF aborts', async () => {
  const { terminalIo } = require('../src/lib/terminal-io');
  const input = new PassThrough();
  const output = new PassThrough();
  // all the answers arrive at once and the pipe is closed, as `printf 'a\nb\n' | arw ...` does
  input.end('first\n\nthird\ny\n');
  const io = terminalIo({ input, output });
  assert.equal(await io.ask('q1'), 'first');
  await new Promise((r) => setTimeout(r, 150)); // runLooseJob between two questions
  assert.equal(await io.ask('q2', 'default'), 'default', 'a blank line is the default answer');
  assert.equal(await io.ask('q3'), 'third');
  assert.equal(await io.confirm('go?'), true);
  await assert.rejects(io.ask('q5'), (err) => err.code === 'ONBOARD_ABORTED' && /input closed/.test(err.message));
  io.close();
});

test('terminal io: a question asked before the line arrives waits for it', async () => {
  const { terminalIo } = require('../src/lib/terminal-io');
  const input = new PassThrough();
  const io = terminalIo({ input, output: new PassThrough() });
  const pending = io.ask('q');
  setTimeout(() => input.write('later\n'), 50);
  assert.equal(await pending, 'later');
  setTimeout(() => input.end(), 20);
  await assert.rejects(io.ask('q2'), (err) => err.code === 'ONBOARD_ABORTED');
  io.close();
});

test('arw project onboard reads two piped answers around a model call', () => {
  const repo = makeRepo();
  write(repo.dir, 'README.md', '# tiny\n');
  sh(repo.dir, ['add', '-A']);
  sh(repo.dir, ['commit', '-q', '-m', 'readme']);
  const cfg = tmpDir('arw-onb-cli-');
  const res = spawnSync(process.execPath, [path.join(__dirname, '..', 'src', 'cli', 'arw.js'), 'project', 'onboard', repo.dir, '--name', 'acme/tiny', '--skip-verify'], {
    input: '\ny\n', // no downstream repository; then approve
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, ARW_EXECUTOR_MODULE: path.join(__dirname, 'fixtures', 'fake-onboard-executor.js'), ARW_RUNS_DIR: path.join(cfg, 'runs'), ARW_REPOS_FILE: path.join(cfg, 'repos.json'), ARW_PROJECTS_DIR: path.join(cfg, 'projects'), ARW_ENV_FILE: path.join(cfg, '.env') },
  });
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.match(res.stdout, /Written:/);
  assert.ok(fs.existsSync(path.join(cfg, 'projects', 'acme', 'tiny', 'profile.md')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(cfg, 'repos.json'), 'utf8')).repos['acme/tiny'].onboard.verification, 'SKIPPED');
});

test('synthesis: the size check counts the Build and test section the written profile gets', async () => {
  const repo = makeRepo();
  const recon = await onboard.reconRepo({ checkout: repo.dir, name: 'acme/shop' });
  const withFlows = (n) => ({ profile: { summary: 'Fees.', modules: [], flows: Array.from({ length: n }, (_, i) => ({ text: `f${i}`, source: 'billing/fees.py:1' })), invariants: [], hot_spots: [] }, viewpoints: [] });
  // 142 flows render to exactly 150 lines without a verification, 153 with one
  const lineCount = (s, verification) => onboard.renderProfile(s, { name: 'acme/shop', verification }).replace(/\n$/, '').split('\n').length;
  const verified = { status: 'VERIFIED', test_command: 'mvn -B -q test' };
  assert.equal(lineCount(withFlows(142)), 150);
  assert.equal(lineCount(withFlows(142), verified), 153);
  const answers = [withFlows(142), withFlows(100)];
  const prompts = [];
  const executor = scriptedExecutor((prompt) => {
    prompts.push(prompt);
    return JSON.stringify(answers[prompts.length - 1]);
  });
  const res = await onboard.synthesizeArtifacts({ name: 'acme/shop', checkout: repo.dir, recon, ctx: {}, verification: verified, runDir: workDir('synth-edge'), executor, models: MODELS });
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(prompts.length, 2, 'a draft that only fits without the section is rejected');
  assert.match(prompts[1], /profile\.md is 153 lines \(limit 150\)/);
  assert.ok(res.profile_md.replace(/\n$/, '').split('\n').length <= 150, 'what is written fits what was validated');
});

test('static commands: a checkout-local wrapper is found with a Windows or a POSIX relative path', () => {
  const dir = tmpDir('arw-onb-wrap-');
  write(dir, 'mvnw.cmd', '@echo off\n');
  write(dir, 'gradlew', '#!/bin/sh\n');
  const { kept, dropped } = onboard.keepStatic([
    { name: 'win', command: '.\\mvnw.cmd checkstyle:check {files}' },
    { name: 'posix', command: './gradlew spotlessCheck {files}' },
    { name: 'missing', command: '.\\nope.cmd run {files}' },
  ], dir);
  assert.deepEqual(kept.map((k) => k.name), ['win', 'posix']);
  assert.deepEqual(kept[0].command, ['.\\mvnw.cmd', 'checkstyle:check', '{files}']);
  assert.deepEqual(dropped.map((d) => [d.name, /not available/.test(d.reason)]), [['missing', true]]);
});
