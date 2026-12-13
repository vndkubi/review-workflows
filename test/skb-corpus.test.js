'use strict';
// Fixed expectations for a small offline regression corpus, no reviewer calls.
const test=require('node:test');
const assert=require('node:assert/strict');
const {extract}=require('../src/lib/skb/scan');
const {build}=require('../src/lib/skb/graph');
const {discover}=require('../src/lib/skb/flows');
const {delta}=require('../src/lib/skb/sync');
const {validate}=require('../src/lib/skb/reason');
const {sha256}=require('../src/lib/util');
function graph(files) {
  const records=new Map();
  const rows=Object.entries(files).map(([path,text])=>{
    const record=extract(path,Buffer.from(text));
    records.set(path,record);
    assert.equal(record.status,'INDEXED');
    return {path,key:path,blob:sha256(text),status:record.status};
  });
  return build([{source:'example',ref:'main',repo:'demo/server',sha:'a'.repeat(40),files:rows}],records);
}
const route='@RestController\n@RequestMapping("/api")\nclass Cart {\n @GetMapping("/cart/{id}")\n public void show() { store.read(); }\n}';
function calls(code,file) {
  const g=graph({'Cart.java':route,[file]:code});
  return g.edges.some(e=>e.kind==='CONSUMES' && e.status==='CANDIDATE');
}
const facts=[
  ['class Cart {}','class','Cart'],
  ['interface Foo {}','interface','Foo'],
  ['import com.example.User;','import','com.example.User'],
  ['@Path("/cart")\nclass C {\n @POST\n public void save() {}\n}','endpoint','POST /cart'],
  ['@Transactional\nclass Service {}','annotation','Transactional'],
  ['@Inject\nclass Handler {}','annotation','Inject'],
  ['@Entity\nclass Order {}','annotation','Entity'],
  ['@EJB\nclass Worker {}','annotation','EJB'],
];
for(const [body,kind,name] of facts) test('structure '+kind+' '+name,()=>{
  assert.ok(graph({'A.java':body}).nodes.some(n=>n.kind===kind && n.name===name));
});
for(const [i,code] of [
  "fetch('/api/cart/1')","axios.get('/api/cart/4')","const root='/api';\nfetch(root+'/cart/2')",
  "fetch('/api/cart/2?query=1')","fetch('/api/cart/2#section')","fetch('/api/cart/8',{method:'GET'})",
  "fetch(\x60/api/cart/\x24{id}\x60)","fetch('/api/cart/abc')",
].entries()) test('web consumer '+i,()=>assert.ok(calls(code,'x.ts')));
for(const [i,code] of [
  '@GET("/api/cart/{id}")','@GET("/api/cart/42")','@GET("/api/cart/1?x=y")',
  'URLSession.shared.dataTask(with: URL(string: "/api/cart/6")!)',
  'let url=URL(string: "/api/cart/1")!\nURLSession.shared.dataTask(with: url)',
  'let url=URL(string: "/api/cart/3")!\nURLSession.shared.data(for: req)',
].entries()) test('mobile consumer '+i,()=>assert.ok(calls(code,i<3?'x.kt':'x.swift')));
for(const [i,code] of [
  "fetch('/api/cart')","fetch('/api/cart/2/pay')","fetch('/v2/cart/1')","fetch('/api/carts/1')",
  "axios.delete('/api/cart/1')","fetch('/api/cart/1',{method:'POST'})","// fetch('/api/cart/1')",
  "const example='/api/cart/1'","axios.put('/api/cart/1')","fetch(other)",
].entries()) test('negative '+i,()=>assert.ok(!calls(code,'x.ts')));
for(const state of ['OPEN','CLOSED','PAID','PENDING','CANCELLED','ERROR','REFUNDED','REJECTED']) {
  test('state mutation '+state,()=>{
    const g=graph({'A.java':'enum State { '+state+' }\nclass Order {\n public void run() { order.status = State.'+state+'; }\n}'});
    assert.ok(g.nodes.some(n=>n.name==='State.'+state));
    assert.ok(g.nodes.some(n=>n.kind==='mutation'));
  });
}
for(const kind of ['failure','retry','timeout','concurrency','recovery','alternative']) test('scenario evidence '+kind,()=>{
  const c={feature:'F',claims:[{kind:'step',text:'read status',basis:'OBSERVED',evidence:['E1']}],
    scenarios:[{kind:'success',text:'ok',evidence:['E1']},{kind:'failure',text:'unknown',evidence:[]},{kind,text:'case',evidence:['E2']}],gaps:[]};
  assert.ok(validate(c,{E1:{}}).length);
  assert.deepEqual(validate(c,{E1:{},E2:{}}),[]);
});
for(const [i,annot] of ['@Scheduled','@WebServlet','@KafkaListener(topics="payment")','@JmsListener(destination="order")','@RabbitListener(queues="events")','@MessageDriven'].entries())
  test('background trigger '+i,()=>{
    const g=graph({'Job.java':'class Job {\n '+annot+'\n public void '+(i===5?'onMessage':'trigger')+'() { db.save(x); }\n}'});
    assert.ok(discover(g).flows.some(f=>f.effects.length));
  });
for(const [i,change] of ['delete','rename','path','method','handler','read','add','same'].entries())
  test('graph delta '+change,()=>{
    const a={'Cart.java':route};
    const b=[{}, {'New.java':route}, {'Cart.java':route.replace('cart','shop')},
      {'Cart.java':route.replace('GetMapping','PostMapping')},{'Cart.java':route.replace('show','view')},
      {'Cart.java':route.replace('read','save')},{...a,'Extra.java':'class Extra {}'},a][i];
    const diff=delta({graph:graph(a)},{graph:graph(b)});
    assert.equal(diff.affected.length>0,change!=='same');
  });
