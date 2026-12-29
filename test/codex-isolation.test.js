'use strict';
// Incident (probe, 2026-10-29, codex 0.163): with project_doc_max_bytes=0 and
// --ignore-user-config a worker still received the user's global
// ~/.codex/AGENTS.md (a persona prompt) and a skill list that included the
// reviewed checkout's .agents/skills and .codex/skills — author-controlled
// text in the developer message. Workers now run with a private CODEX_HOME
// that holds only the credentials (and, with CODEX_USE_USER_CONFIG=1, the
// config files), and with the skill list turned off.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir } = require('./helpers');
const { codexArgs, prepareCodexHome, runCodex } = require('../src/lib/codex');

function withEnv(vars, fn) {
  const before = {};
  for (const k of Object.keys(vars)) { before[k] = process.env[k]; if (vars[k] == null) delete process.env[k]; else process.env[k] = vars[k]; }
  const restore = () => { for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
  try {
    const r = fn();
    if (r && typeof r.then === 'function') return r.finally(restore);
    restore();
    return r;
  } catch (err) {
    restore();
    throw err;
  }
}

test('Codex cannot publish a payment-bearing working directory as session context', async () => {
  const dir = tmpDir('arw-worker-');
  const fake = path.join(dir,'fake.js'), started = path.join(dir,'started');
  fs.writeFileSync(fake, "require('fs').writeFileSync("+JSON.stringify(started)+",'yes')");
  const unsafe = path.join(dir,'4111'.padEnd(16,'1'));
  fs.mkdirSync(unsafe);
  const alias = path.join(dir,'alias');
  fs.symlinkSync(unsafe,alias,process.platform === 'win32' ? 'junction' : 'dir');
  const vars = {CODEX_BIN:fake,CODEX_HOME:path.join(dir,'empty'),CODEX_ARW_HOME:path.join(dir,'home'),CODEX_USE_USER_CONFIG:null};
  for (const [mode,cwd,attemptDir] of [
    ['auto',unsafe,path.join(dir,'attempt')],
    ['auto',alias,path.join(dir,'alias-attempt')],
    ['restricted',dir,path.join(unsafe,'restricted')],
    ['restricted',dir,path.join(dir,'cvv','000')],
    ['restricted',dir,path.join(dir,'4111','1111','1111','1111')],
    ['restricted',dir,path.join(dir,'cvv=000','nested')]
  ]) {
    fs.mkdirSync(attemptDir,{recursive:true});
    const temp = {TEMP:attemptDir,TMP:attemptDir,TMPDIR:attemptDir};
    await withEnv({...vars,...temp,ARW_PAYMENT_DATA:mode},()=>assert.rejects(
      runCodex({prompt:'ordinary',cwd,attemptDir,timeoutMs:10000}),
      {message:'Payment data in worker directory'}));
    assert.equal(fs.existsSync(started),false);
  }
});

function userHome() {
  const src = tmpDir('arw-codex-user-');
  fs.writeFileSync(path.join(src, 'auth.json'), '{"tokens":"user"}');
  fs.writeFileSync(path.join(src, 'AGENTS.md'), '# SYSTEM IDENTITY\n');
  fs.writeFileSync(path.join(src, 'AGENTS.override.md'), 'override\n');
  fs.writeFileSync(path.join(src, 'config.toml'), 'model = "x"\n');
  fs.writeFileSync(path.join(src, 'deepseek.config.toml'), 'model = "d"\n');
  fs.mkdirSync(path.join(src, 'skills', 'deep-research-agents'), { recursive: true });
  fs.writeFileSync(path.join(src, 'skills', 'deep-research-agents', 'SKILL.md'), '---\nname: x\n---\n');
  return src;
}

test('every worker call turns the skill list off, with or without the user config', () => {
  for (const user of [null, '1']) {
    withEnv({ CODEX_USE_USER_CONFIG: user }, () => {
      const args = codexArgs({ cwd: '.', outFile: 'o', sandbox: 'read-only' });
      const i = args.indexOf('skills.include_instructions=false');
      assert.ok(i > 0 && args[i - 1] === '-c', args.join(' '));
    });
  }
});

test('the private home gets the credentials only: no global instructions, no skills, no config', () => {
  const source = userHome();
  const home = path.join(tmpDir('arw-codex-home-'), 'h');
  prepareCodexHome({ source, home, userConfig: false });
  assert.deepEqual(fs.readdirSync(home).sort(), ['auth.json']);
  assert.equal(fs.readFileSync(path.join(home, 'auth.json'), 'utf8'), '{"tokens":"user"}');
});

test('with CODEX_USE_USER_CONFIG=1 the config files come along, the instructions and skills still do not', () => {
  const source = userHome();
  const home = path.join(tmpDir('arw-codex-home-'), 'h');
  prepareCodexHome({ source, home, userConfig: true });
  assert.deepEqual(fs.readdirSync(home).sort(), ['auth.json', 'config.toml', 'deepseek.config.toml']);
});

test('no auth.json (API key or BYOK provider): the home is made and nothing asks for a login', () => {
  const source = tmpDir('arw-codex-user-');
  fs.writeFileSync(path.join(source, 'AGENTS.md'), 'x\n');
  const home = path.join(tmpDir('arw-codex-home-'), 'h');
  assert.doesNotThrow(() => prepareCodexHome({ source, home, userConfig: false }));
  assert.deepEqual(fs.readdirSync(home), []);
  // A missing source home is the same case.
  assert.doesNotThrow(() => prepareCodexHome({ source: path.join(source, 'missing'), home, userConfig: false }));
});

test('a copy codex refreshed in the private home is not overwritten by an older user file', () => {
  const source = userHome();
  const home = path.join(tmpDir('arw-codex-home-'), 'h');
  prepareCodexHome({ source, home, userConfig: false });
  const priv = path.join(home, 'auth.json');
  fs.writeFileSync(priv, '{"tokens":"refreshed"}');
  const later = new Date(Date.now() + 60000);
  fs.utimesSync(priv, later, later);
  prepareCodexHome({ source, home, userConfig: false });
  assert.equal(fs.readFileSync(priv, 'utf8'), '{"tokens":"refreshed"}');
  // A newer login on the user side wins.
  const newer = new Date(Date.now() + 120000);
  fs.writeFileSync(path.join(source, 'auth.json'), '{"tokens":"relogin"}');
  fs.utimesSync(path.join(source, 'auth.json'), newer, newer);
  prepareCodexHome({ source, home, userConfig: false });
  assert.equal(fs.readFileSync(priv, 'utf8'), '{"tokens":"relogin"}');
});

test('payment data reaches only a fresh filtered worker without repository tools', async t => {
  const dir = tmpDir('arw-payment-');
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  const fake = path.join(dir,'fake.js');
  fs.writeFileSync(fake, [
    "const a = process.argv.slice(2);",
    "let prompt = ''; process.stdin.on('data', s => prompt += s);",
    "process.stdin.on('end', () => {",
    "  require('fs').writeFileSync(a[a.indexOf('-o')+1],JSON.stringify({a,prompt,cwd:process.cwd()}));",
    "  console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1}}));",
    "});",
  ].join('\n'));
  const vars = {CODEX_BIN:fake,CODEX_HOME:userHome(),CODEX_ARW_HOME:path.join(dir,'home'),CODEX_USE_USER_CONFIG:null};
  for (const mode of ['auto','restricted']) {
    const attemptDir = path.join(dir,mode,'abba'+'1'.repeat(16)+'abcdefabcdef');
    const prompt = mode==='auto' ? 'cvv=368' : 'ordinary code';
    const res = await withEnv({...vars,ARW_PAYMENT_DATA:mode},()=>runCodex({
      cwd:dir,attemptDir,prompt,model:'gpt-6-luna',mcpServer:{name:'unsafe',command:'unsafe'},
    }));
    assert.ok(res.ok,res.error_message);
    const out=JSON.parse(res.output);
    assert.equal(out.prompt,mode==='auto'?'[REDACTED:payment]':prompt);
    assert.equal(fs.readFileSync(path.join(attemptDir,'prompt.txt'),'utf8'),out.prompt);
    assert.ok(!out.a.join(' ').includes('unsafe'));
    for(const flag of ['--ephemeral','--ignore-user-config','features.shell_tool=false','mcp_servers={}']) assert.ok(out.a.includes(flag));
    assert.equal(out.cwd.includes('1'.repeat(16)),false);
    assert.equal(fs.existsSync(out.cwd),false);
    assert.match(path.basename(out.cwd),/^arw-worker-/);
    assert.equal(res.thread_id,null);
  }
});

// An absent <name>.config.toml let Codex send the BYOK model to its default endpoint.
test('a missing or stale named profile blocks dispatch before fresh and resumed jobs', async () => {
  const dir = tmpDir('arw-profile-'), source = userHome(), home = path.join(dir, 'worker');
  fs.mkdirSync(home);
  const fake = path.join(dir, 'fake.js'), marker = path.join(dir, 'started');
  fs.writeFileSync(fake, "require('fs').writeFileSync(" + JSON.stringify(marker) + ",'yes')");
  const vars = { CODEX_BIN: fake, CODEX_HOME: source, CODEX_ARW_HOME: home,
    CODEX_USE_USER_CONFIG: '1', CODEX_PROFILE: 'corp', ARW_PAYMENT_DATA: 'auto' };
  await withEnv(vars, async () => {
    for (const resumeThreadId of [null, 'thread']) {
      const file = 'corp.config.toml';
      fs.writeFileSync(path.join(home, file), '# stale');
      if (resumeThreadId) {
        fs.writeFileSync(path.join(source, file), '# current');
        fs.utimesSync(path.join(home, file), new Date(), new Date(Date.now() + 60000));
      }
      const res = await runCodex({ cwd: dir, attemptDir: dir, prompt: 'OK', model: 'custom', resumeThreadId });
      assert.equal(res.error_class, 'config');
      assert.match(res.error_message, /CODEX_PROFILE/);
      assert.equal(fs.existsSync(marker), false);
    }
  });
});

test('payment isolation takes precedence over user config without affecting ordinary Codex jobs', async () => {
  const dir = tmpDir('arw-payment-config-');
  const fake = path.join(dir, 'fake.js');
  const home = path.join(dir, 'worker');
  const source = userHome();
  fs.writeFileSync(path.join(source, 'normal.config.toml'), '# ordinary profile');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'config.toml'), '# ordinary profile');
  fs.writeFileSync(fake, [
    "const fs=require('node:fs'), args=process.argv.slice(2), home=process.env.CODEX_HOME;",
    "process.stdin.resume(); process.stdin.on('end',()=>{",
    "fs.writeFileSync(args[args.indexOf('-o')+1], JSON.stringify({args,home,files:fs.readdirSync(home),profile:process.env.CODEX_PROFILE}));",
    "console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1}})); });",
  ].join('\n'));
  const vars = { CODEX_BIN: fake, CODEX_HOME: source, CODEX_ARW_HOME: home, CODEX_PROFILE: 'normal',
    CODEX_USE_USER_CONFIG: '1', ARW_WORKER_ENV: 'CODEX_PROFILE', ARW_EXECUTOR_MODULE: null, ARW_EXECUTOR: 'codex' };
  const call = (name, prompt) => runCodex({ cwd: dir, attemptDir: path.join(dir, name), model: 'gpt-6-luna', prompt });
  await withEnv({ ...vars, ARW_PAYMENT_DATA: 'restricted' }, async () => {
    const result = await call('restricted', 'ordinary code');
    assert.ok(result.ok, result.error_message);
    const out = JSON.parse(result.output);
    assert.notEqual(out.home, home);
    assert.ok(out.files.includes('auth.json'));
    assert.ok(!out.files.some(f => f.endsWith('.toml')));
    assert.equal(out.profile, undefined);
    assert.equal(process.env.CODEX_USE_USER_CONFIG, '1');
    assert.equal(process.env.CODEX_PROFILE, 'normal');
    for (const flag of ['--ephemeral', '--ignore-user-config', 'features.shell_tool=false', 'mcp_servers={}']) assert.ok(out.args.includes(flag));
    assert.ok(!out.args.includes('-p'));
    const payment = require('../src/lib/payment-data');
    // The driver error must identify the blocker without printing request data.
    for (const [extra, conflict, reason] of [
      [{ images: ['private.png'] }, {}, 'images'],
      [{ resumeThreadId: 'private-thread' }, {}, 'resumeThreadId'],
      [{}, { ARW_EXECUTOR_MODULE: 'private.js' }, 'ARW_EXECUTOR_MODULE'],
      [{}, { ARW_EXECUTOR: 'copilot' }, 'ARW_EXECUTOR=copilot'],
    ]) {
      withEnv(conflict, () => assert.throws(() => payment.paymentRequest({ prompt: 'private text', ...extra }), err =>
        err.message.includes('fresh text-only') && err.message.includes(reason) && !err.message.includes('private')));
    }
  });
  await withEnv({ ...vars, ARW_PAYMENT_DATA: 'auto' }, async () => {
    // Reproduce the driver's context-budget dispatch with user config enabled.
    const protectedCall = require('../src/lib/context-budget').execute(runCodex, {
      cwd: dir, attemptDir: path.join(dir, 'masked'), model: 'gpt-6-luna', prompt: 'cvv=368',
    });
    const [protectedJob, ordinary] = await Promise.all([protectedCall, call('plain', 'ordinary code')]);
    assert.ok(protectedJob.ok && ordinary.ok);
    const protectedOut = JSON.parse(protectedJob.output), normal = JSON.parse(ordinary.output);
    assert.notEqual(protectedOut.home, normal.home);
    assert.ok(protectedOut.args.includes('--ignore-user-config'));
    assert.equal(normal.home, home);
    assert.ok(normal.args.includes('normal'));
  });
});

test('BYOK-only payment workers use the selected key without login, user TOML or extra credentials', async () => {
  const dir = tmpDir('arw-byok-');
  const source = path.join(dir,'source'), fake = path.join(dir,'fake.js');
  fs.mkdirSync(source);
  const file = path.join(source,'arw-payment.json');
  const config = {base_url:'https://models.example.org/v1',env_key:'CORP_API_KEY'};
  fs.writeFileSync(file,JSON.stringify(config));
  fs.writeFileSync(path.join(source,'config.toml'),'[mcp_servers.untrusted]\ncommand="ignore"');
  fs.writeFileSync(fake, `
    const fs=require('node:fs'), args=process.argv.slice(2), e=process.env;
    let prompt='';
    process.stdin.on('data',s=>prompt+=s).on('end',()=>{
      const ok=e.ARW_BYOK_API_KEY==='synthetic-only' && !e.CORP_API_KEY && !e.OPENAI_API_KEY &&
        !e.CODEX_PROFILE && !e.GH_TOKEN && !e.OPENAI_BASE_URL && !e.CODEX_API_KEY;
      fs.writeFileSync(args[args.indexOf('-o')+1], JSON.stringify({ok,args,prompt,home:e.CODEX_HOME,files:fs.readdirSync(e.CODEX_HOME)}));
      console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1}}));
    });`);
  await withEnv({CODEX_HOME:source,CODEX_ARW_HOME:path.join(dir,'private'),CODEX_BIN:fake,
    CODEX_USE_USER_CONFIG:'1',CODEX_PROFILE:'ordinary',ARW_PAYMENT_PROVIDER:'byok',
    ARW_EXECUTOR:'codex',ARW_EXECUTOR_MODULE:null,ARW_WORKER_ENV:'GH_TOKEN,CORP_API_KEY',
    GH_TOKEN:'other',CORP_API_KEY:'synthetic-only',ARW_PAYMENT_DATA:'restricted'},async()=>{
    const call = name => runCodex({cwd:dir,attemptDir:path.join(dir,name),prompt:'cvv=368',model:'corp-model'});
    const auth = () => require('../src/lib/setup').codexAuthState({home:source});
    assert.equal(auth().ok,true);
    const manifest = () => JSON.stringify(require('../src/lib/freeze').executionManifest());
    const before = manifest();
    assert.doesNotMatch(before,/synthetic-only|models\.example/);
    for (const mode of ['restricted','auto']) {
      const result = await withEnv({ARW_PAYMENT_DATA:mode, OPENAI_API_KEY:'other', OPENAI_BASE_URL:'https://other.example.org',
        CODEX_API_KEY:'other'},()=>call(mode));
      assert.ok(result.ok,result.error_message);
      const out = JSON.parse(result.output);
      assert.ok(out.ok);
      assert.deepEqual(out.files,[]);
      assert.equal(fs.existsSync(out.home),false);
      assert.equal(out.prompt.trim(),'[REDACTED:payment]');
      assert.doesNotMatch(result.output,/synthetic-only/);
      for (const flag of ['--ignore-user-config','--ephemeral','features.shell_tool=false','mcp_servers={}',
        'model_provider="arw_payment"','model_providers.arw_payment.base_url="https://models.example.org/v1"',
        'model_providers.arw_payment.env_key="ARW_BYOK_API_KEY"','corp-model']) assert.ok(out.args.includes(flag),flag);
      fs.writeFileSync(path.join(source,'auth.json'),'{}');
    }
    await withEnv({CORP_API_KEY:null,OPENAI_API_KEY:'other'},async()=>{
      assert.equal(auth().ok,false);
      await assert.rejects(call('missing'),/payment BYOK/i);
    });
    fs.writeFileSync(file,JSON.stringify({...config,base_url:'https://different.example.org/v1'}));
    assert.notEqual(manifest(),before);
    for (const extra of [{base_url:'http://models.example.org'},{base_url:'https://user:fixture@models.example.org'},
      {base_url:'https://example.org/?key=fixture'},{env_key:'GH_TOKEN'},{mcp_servers:{}},{wire_api:'chat'}]) {
      fs.writeFileSync(file,JSON.stringify({...config,...extra}));
      await assert.rejects(call('unsafe'),/payment BYOK/i);
    }
    fs.unlinkSync(file);
    await assert.rejects(call('absent'),/payment BYOK/i);
  });
});

test('arw ticket loads restricted payment mode and user config together from .env', () => {
  const dir = tmpDir('arw-payment-cli-');
  const file = path.join(dir, 'ticket.md'), fake = path.join(dir, 'codex.js');
  const config = path.join(dir, '.env');
  const settings = 'ARW_PAYMENT_DATA=restricted\nCODEX_USE_USER_CONFIG=1\nCODEX_PROFILE=ordinary\n';
  fs.writeFileSync(config, settings);
  fs.writeFileSync(file, '# Search\n\n## Acceptance Criteria\n- Boost exact symbol matches above fuzzy name matches.\n');
  fs.writeFileSync(fake, [
    "const fs=require('node:fs'), a=process.argv.slice(2);",
    "process.stdin.resume();process.stdin.on('end',()=>{",
    "if (!a.includes('--ignore-user-config') || !a.includes('--ephemeral') || a.includes('-p') || !a.includes('mcp_servers={}')) process.exit(1);",
    "fs.writeFileSync(a[a.indexOf('-o')+1], JSON.stringify({missing:[],invalid:[]}));",
    "fs.writeFileSync(__filename+'.ran','ok');",
    "console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1}}));});",
  ].join('\n'));
  const env = { ...process.env, ARW_ENV_FILE: config, ARW_RUNS_DIR: dir, CODEX_BIN: fake,
    CODEX_HOME: userHome(), CODEX_ARW_HOME: path.join(dir, 'private'), ARW_EXECUTOR: 'codex',
    ARW_EXECUTOR_MODULE: '', ARW_SPEC_MODE: 'lightweight', ARW_REQUIREMENTS_AUDIT: 'on' };
  for (const k of ['ARW_PAYMENT_DATA','CODEX_USE_USER_CONFIG','CODEX_PROFILE']) delete env[k];
  const r = require('node:child_process').spawnSync(process.execPath,
    [path.join(__dirname, '../src/cli/arw.js'), 'ticket', 'TEST-13', '--from-file', file], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /LIGHTWEIGHT_READY/);
  assert.ok(fs.existsSync(fake + '.ran'));
  assert.equal(fs.readFileSync(config, 'utf8'), settings);
  // The normal CLI must use payment BYOK even with no subscription or profile.
  const byok = path.join(dir,'byok');
  fs.mkdirSync(byok);
  fs.writeFileSync(path.join(byok,'arw-payment.json'),JSON.stringify({base_url:'https://example.org/v1',env_key:'CORP_API_KEY'}));
  fs.writeFileSync(config,'ARW_PAYMENT_DATA=restricted\nARW_PAYMENT_PROVIDER=byok\nCODEX_MODEL=corp-model\n');
  fs.appendFileSync(fake, "\nif(process.env.ARW_BYOK_API_KEY!=='synthetic-only' || !process.argv.includes('corp-model')) process.exit(1);");
  delete env.ARW_PAYMENT_PROVIDER;
  delete env.CODEX_MODEL;
  const second = require('node:child_process').spawnSync(process.execPath,
    [path.join(__dirname, '../src/cli/arw.js'), 'ticket', 'TEST-14', '--from-file', file],
    { env:{...env,CODEX_HOME:byok,CORP_API_KEY:'synthetic-only'}, encoding:'utf8' });
  assert.equal(second.status,0,second.stdout + second.stderr);
  assert.match(second.stdout,/LIGHTWEIGHT_READY/);
});

test('a repository worker cannot submit a result after a reported tool event', async t => {
  const dir = tmpDir('arw-source-worker-');
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const fake = path.join(dir,'fake.js');
  fs.writeFileSync(fake, [
    "process.stdin.resume(); process.stdin.on('end', () => {",
    "  require('fs').writeFileSync(process.argv[process.argv.indexOf('-o')+1], '{}');",
    "  console.log(JSON.stringify({type:'item.started',item:{type:'collab_tool_call'}}));",
    "});",
  ].join('\n'));
  const opts = {cwd:dir,attemptDir:path.join(dir,'attempt'),model:'gpt-6-luna',prompt:'test',promptOnly:true};
  const vars = {CODEX_BIN:fake,CODEX_HOME:path.join(dir,'source'),CODEX_ARW_HOME:path.join(dir,'home'),CODEX_USE_USER_CONFIG:null};
  const res = await withEnv(vars,()=>runCodex(opts));
  assert.equal(res.ok,false);
  assert.equal(res.output,null);
  assert.equal(res.error_class,'integrity');
  await withEnv(vars,()=>assert.rejects(runCodex({...opts,resumeThreadId:'previous'}),/fresh/));
  await withEnv(vars,()=>assert.rejects(runCodex({...opts,sandbox:'workspace-write'}),/read-only/));
  await withEnv({...vars,CODEX_ARW_HOME:vars.CODEX_HOME},()=>assert.rejects(runCodex(opts),/private Codex home/));
  fs.writeFileSync(path.join(vars.CODEX_ARW_HOME,'AGENTS.md'),'marker');
  await withEnv(vars,()=>assert.rejects(runCodex(opts),/private Codex home/));
});

test('runCodex spawns codex with the private home, never the user one', async () => {
  const dir = tmpDir('arw-codex-spawn-');
  const source = userHome();
  const home = path.join(dir, 'private');
  // A stand-in codex: writes the CODEX_HOME it was given to the -o file.
  const fake = path.join(dir, 'fake-codex.js');
  fs.writeFileSync(fake, [
    "const a = process.argv.slice(2);",
    "process.stdin.resume(); process.stdin.on('end', () => {",
    "  require('fs').writeFileSync(a[a.indexOf('-o') + 1], String(process.env.CODEX_HOME));",
    "  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1 } }) + '\\n');",
    "});",
  ].join('\n'));
  const res = await withEnv({ CODEX_BIN: fake, CODEX_HOME: source, CODEX_ARW_HOME: home, CODEX_USE_USER_CONFIG: null }, () =>
    runCodex({ prompt: 'p', cwd: dir, attemptDir: path.join(dir, 'attempt'), timeoutMs: 30000 }));
  assert.ok(res.ok, res.error_message);
  assert.equal(path.resolve(res.output), path.resolve(home));
  assert.ok(fs.existsSync(path.join(home, 'auth.json')));
  assert.ok(!fs.existsSync(path.join(home, 'AGENTS.md')));
});

test('a fresh worker exposes only its private input count when killed before turn completion',async()=>{
  const dir=tmpDir('arw-private-meter-'),home=path.join(dir,'worker');
  const fake=path.join(dir,'fake.js');
  fs.writeFileSync(fake,`
    const fs=require('node:fs'),path=require('node:path');
    const iso=new Date().toISOString(),thread_id=require('node:crypto').randomUUID();
    const dir=path.join(process.env.CODEX_HOME,'sessions',...iso.slice(0,10).split('-'));
    fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,'rollout-fixture-'+thread_id+'.jsonl'),
      JSON.stringify({timestamp:iso,type:'event_msg',payload:{type:'token_count',
      info:{total_token_usage:{input_tokens:8192}}}})+'\\n');
    console.log(JSON.stringify({type:'thread.started',thread_id}));
    process.exitCode=1;
  `);
  let read;
  const res=await withEnv({CODEX_BIN:fake,CODEX_HOME:userHome(),CODEX_ARW_HOME:home,ARW_SESSION_RESUME:'on'},()=>
    runCodex({prompt:'probe',cwd:dir,attemptDir:path.join(dir,'attempt'),timeoutMs:15000,watchInput:fn=>{read=fn}}));
  assert.equal(res.ok,false);
  assert.equal(res.turns,0);
  assert.equal(read(),8192);
});
