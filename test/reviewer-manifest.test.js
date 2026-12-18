'use strict';
// Seen on appsmithorg/appsmith#21720. Two deletions and yarn.lock had no owner.
const test = require('node:test');
const assert = require('node:assert/strict');
const { coverage } = require('../src/lib/reviewer-snapshot');
const rows = [
  {path:'src/Old.ts',status:'D',unsupported:'deleted',oldMode:'100644'},
  {path:'src/index.ts',status:'M'}, {path:'package.json',status:'M'},
  {path:'yarn.lock',status:'M'},
];
const files = ['src/index.ts','package.json'];
const diff = [{path:'src/index.ts',hunks:[{lines:[{type:'-',text:'import Old from "./Old"'}]}]}];
function setup() {
  const u = {id:'T1',kind:'technical',roles:['technical'],covers:files.map(f=>'file:'+f)};
  const built = {units:[u,{id:'V0',hunt:true,roles:['technical'],covers:['viewpoint:V0']}],required_coverage:[]};
  require('../src/lib/reviewer-scope').attach(built,rows,diff);
  return {built,u};
}
const cite = (path,revision='head')=>({kind:'code',path,revision,quote:'some actual content'});
test('reviewer can account for deleted files and locks only with paired evidence',()=>{
  const {built,u}=setup();
  assert.equal(u.covers.length,4);
  assert.deepEqual(built.units[1].covers,['viewpoint:V0']);
  const evidence=[[cite('src/Old.ts','base'),cite('src/index.ts')],[cite('src/index.ts')],[cite('package.json')],[cite('yarn.lock'),cite('package.json')]];
  const count=()=>coverage(rows,built,[{unit_id:'T1',role:'technical',packet:{coverage:rows.map(({path},i)=>({
    id:'file:'+path,disposition:'reviewed',evidence:evidence[i],note:'Checked the remaining consumers'
  }))}}],{checks:[],impacts:[],leads:[],items:[]}).reviewed;
  assert.equal(count(),4);
  evidence[0][0].revision='head';
  assert.equal(count(),3);
  evidence[3][1].repo='another';
  assert.equal(count(),2);
  evidence[0]=[cite('src/Old.ts','base')];
  assert.equal(count(),2);
});
test('unrelated evidence, unsupported paths and missing peers cannot close the manifest',()=>{
  const scope=require('../src/lib/reviewer-scope');
  assert.equal(scope.candidates(rows).length,2);
  assert.deepEqual(scope.candidates([{path:'vendor/yarn.lock',status:'M'},{path:'img',status:'D',oldMode:'120000',unsupported:'deleted'}]),[]);
  const {u}=setup();
  assert.equal(scope.proven(u,{id:'file:yarn.lock',evidence:[cite('yarn.lock'),cite('elsewhere.json')],note:'read'}),false);
});
