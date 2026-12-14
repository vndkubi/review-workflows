'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {rank}=require('../src/lib/behavior/readers');
const change={id:'edit',field:'p.Item.ready'};
const noise=Array.from({length:8},(_,i)=>({path:'A.java',line:i+1,text:'if (other.ready) {}'}));
for(const [i,text] of [
 'if (x.ready) run();','if(!x.ready)return;','while(x.ready){}','return x.ready ? a : b;',
 'if (x.ready && b) f();','return x.ready;','if (x.ready == false) throw e;',
 'if (a || x.ready) return;','if(this.ready) f();','if (a.b.ready) save();',
 'if (x.isReady()) save();','if(x.getReady())exit();','if(alias.ready) exit();','return alias.ready;',
 'if (copy.isReady()) exit();','if (!y.getReady()) return;','if (copy.ready) f();',
 'return x.isReady();','if (y.ready && z) go();','if (ref.ready) save();',
 'if (other.ready){}','if (ready){}','int ready = 1;','// if(x.ready)','if (a.readyNow){}',
 'String s="if(x.ready)";','if (new Other().ready){}','if (local.ready) {}','if (unrelated.isReady()){}','obj.ready = true;'
].entries())test('reader '+i+' '+text,()=>{
 const loc={path:'Z.java',line:42};
 const direct=i<10,indirect=i>=10&&i<20;
 const readers=direct?[{...loc,change_id:'edit',binding:'EXACT'}]:[];
 const paths=indirect?[{change_id:'edit',steps:[{...loc,kind:'CONTROLS',revision:'reviewed'}]}]:[];
 const rows=rank(change,readers,paths,[...noise,{...loc,text}]);
 const hit=rows.slice(0,5).find(x=>x.path===loc.path);
 if(direct||indirect)assert.equal(hit?.rank,direct?'R2':'R3');
 assert.ok(rows.filter(x=>x.binding==='EXACT').every(x=>direct&&x.path===loc.path));
});
