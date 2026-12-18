'use strict';
// Seen on appsmithorg/appsmith#21720: one 32-file job had almost 15x the lines of another.
const test=require('node:test');
const assert=require('node:assert/strict');
function fixture(){
  const files=Array.from({length:32},(_,i)=>'src/'+i+'.ts');
  const unit={id:'T1',kind:'technical',covers:files.map(f=>'file:'+f),roles:['technical'],checks:['A','B'],
    impacts:[{id:'C1',from:{path:files[3]},to:{path:files[1]}}],check_sites:{A:[{path:files[4],line:7}]},
    special_files:[{path:files[31],peer:files[4],kind:'deletion'}]};
  const hunt={id:'V0',kind:'viewpoint',hunt:true,covers:['viewpoint:V0',...unit.covers]};
  const diff=files.map(path=>({path,added:170,removed:5}));
  return {unit,hunt,diff,files};
}
test('stable chunks retain file ownership, paired paths, sites, callers and independent hunts',()=>{
  const {unit,hunt,diff,files}=fixture();
  const {partition}=require('../src/lib/reviewer-chunks');
  const backup=structuredClone([unit,hunt]);
  partition([unit,hunt],diff);
  const chunks=unit.chunks;
  assert.equal(chunks.length,6);
  assert.deepEqual(chunks.flatMap(g=>g.paths).sort(),files.sort());
  assert.deepEqual(chunks.flatMap(g=>g.callers),['C1']);
  assert.equal(chunks.flatMap(g=>g.sites).length,1);
  assert.ok(chunks.find(g=>g.paths.includes('src/4.ts')).paths.includes('src/31.ts'));
  const {chunks:_,...rest}=unit;
  assert.deepEqual([rest,hunt],backup);
  partition(backup,diff.reverse());
  assert.deepEqual(backup[0].chunks,chunks);
});
test('unknown parent targets cannot silently drop a caller',()=>{
  const {unit,diff}=fixture();
  unit.impacts[0].to.path='missing';
  assert.throws(()=>require('../src/lib/reviewer-chunks').partition([unit],diff),/lost caller/);
});
