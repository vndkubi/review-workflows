'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { tmpDir, write, sh } = require('./helpers');
const { javaCallGraph, javaVersion } = require('../src/lib/java-ast');
const { analyze } = require('../src/lib/java-capabilities');

const env = { ...process.env, ARW_JAVA_CAPABILITIES:'on', ARW_JAVA_SEMANTIC_GRAPH:'on', ARW_INDEX_CACHE:'off' };
const examples = {
  core: [
    ['void run(java.sql.Connection c) throws Exception { c.commit(); }','transaction'],
    ['void run(java.sql.Connection c) throws Exception { c.rollback(); }','transaction'],
    ['void run(java.sql.Statement s) throws Exception { s.executeUpdate("update t set a=1"); }','persistence'],
    ['void run(java.util.concurrent.Executor e) { e.execute(()->{}); }','concurrency'],
    ['void run(java.util.concurrent.locks.Lock l) { l.lock(); }','concurrency'],
    ['void run(java.util.Timer t, java.util.TimerTask a) { t.schedule(a,0L); }','schedule'],
  ],
  javax: [
    ['@javax.ejb.Stateless','ejb'], ['@javax.servlet.annotation.WebServlet("/v1")','http'],
    ['@javax.ejb.MessageDriven','messaging'], ['@javax.ejb.Schedule void tick() {}','schedule'],
    ['@javax.ejb.TransactionAttribute','transaction'], ['@javax.annotation.security.RolesAllowed("admin")','security'],
  ],
  jakarta: [
    ['@jakarta.ws.rs.Path("/v1")','http'], ['@jakarta.inject.Inject String service;','injection'],
    ['@jakarta.persistence.Entity','persistence'], ['@jakarta.transaction.Transactional','transaction'],
    ['void handle(@jakarta.enterprise.event.Observes String e) {}','event'],
    ['@jakarta.interceptor.AroundInvoke void invoke() {}','interceptor'],
  ],
  spring: [
    ['@org.springframework.web.bind.annotation.RestController','http'],
    ['@org.springframework.beans.factory.annotation.Autowired String foo;','injection'],
    ['@org.springframework.context.event.EventListener void consume() {}','event'],
    ['@org.springframework.transaction.annotation.Transactional','transaction'],
    ['@org.springframework.jms.annotation.JmsListener(destination="tasks") void consume() {}','messaging'],
    ['@org.springframework.scheduling.annotation.Scheduled void run() {}','schedule'],
  ],
};
test('four Java families, six positive, four negative and two ambiguous sources each', {skip: javaVersion()<11}, async t => {
  const cwd = tmpDir('arw-java-matrix-');
  sh(cwd,['init','-q']);
  const rows = [];
  for (const [group, positive] of Object.entries(examples)) {
    const cases = [...positive,
      ['// @jakarta.ejb.Stateless\n',null],
      ['String literal = "@org.springframework.stereotype.Controller";',null],
      ['@vendor.Transactional void run() {}',null],
      ['/* bus.fire(x); */ void run() {}',null],
      ['@Inject String missing;', 'gap'],
      ['@Transactional void missing() {}', 'gap'],
    ];
    for (const [i,[body,kind]] of cases.entries()) {
      const name = 'Sample'+i, file = group+'/'+name+'.java';
      const before = body.startsWith('@') && !/[;{}]/.test(body);
      write(cwd,file,'package '+group+';\n'+(before?body:'')+'\nclass '+name+' {\n'+(before?'':body)+'\n}\n');
      rows.push({ file,kind });
    }
  }
  const extra = {
    'store/Bridge.java':'package store; class Bridge { void publish() { events.publishEvent(new Created()); broker.send("orders", "ok"); } }',
    'store/SpringListener.java':'package store; class SpringListener { @org.springframework.context.event.EventListener void receive(Created e){} @org.springframework.jms.annotation.JmsListener(destination="orders") void listen(String s){} }',
    'store/Resource.java':'package store; @jakarta.ws.rs.Path("/orders") class Resource { @jakarta.inject.Inject Service svc; @jakarta.ws.rs.POST void handle(){svc.send();} }',
    'store/Service.java':'package store; import jakarta.enterprise.event.Event; class Service { @jakarta.inject.Inject Event<Created> bus; @jakarta.transaction.Transactional void send(){bus.fire(new Created());} } class Created {}',
    'store/Listener.java':'package store; class Listener { void listen(@jakarta.enterprise.event.Observes Created c){db.persist(c);} Db db; } class Db { void persist(Created c){} }',
  };
  for (const [file, body] of Object.entries(extra)) write(cwd,file,body);
  sh(cwd,['add','--','core','javax','jakarta','spring','store']);
  sh(cwd,['commit','-qm','fixtures']);
  const changed = rows.map(r=>r.file).concat('store/Resource.java','store/Bridge.java');
  const ast = javaCallGraph(cwd,[...new Set([...changed,...Object.keys(extra)])],{env});
  assert.ifError(ast.error);
  assert.deepEqual(ast.parseErrors,[]);
  const result = analyze({cwd, head:'HEAD', changed, ast, env});
  for (const {file,kind} of rows) await t.test(file+' '+(kind || 'negative'),()=>{
    const seen = result.facts.filter(f=>f.file===file && f.kind!=='java');
    if (!kind) assert.deepEqual(seen,[]);
    else if (kind==='gap') assert.ok(result.gaps.some(g=>g.startsWith(file+': unresolved annotation')));
    else assert.ok(seen.some(f=>f.kind===kind),JSON.stringify(seen));
  });
  assert.ok(result.edges.some(e=>e.kind==='static-call' && e.to.symbol==='store.Service.send'));
  assert.ok(result.edges.some(e=>e.kind==='event' && e.to.symbol==='store.Listener.listen'));
  assert.ok(result.edges.some(e=>e.kind==='spring-event' && e.to.symbol==='store.SpringListener.receive'));
  assert.ok(result.edges.some(e=>e.kind==='messaging' && e.to.symbol==='store.SpringListener.listen'));
  assert.ok(result.facts.some(f=>f.file==='store/Listener.java' && f.kind==='persistence'));
  const fallback = analyze({cwd,head:'HEAD',changed,ast:null,env});
  assert.ok(fallback.gaps.some(g=>g.includes('javac')));
  assert.equal(fallback.edges.length,0);
});
