'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { questions, attach, prompt } = require('../src/lib/java-business');

test('business checks follow Java dispatch but stay off unrelated units', () => {
  const facts = ['http','transaction','event','persistence','concurrency'].map((kind,i) => ({kind,file:i ? 'B.java':'A.java',line:i+1}));
  const edges = [{kind:'event',confidence:'CANDIDATE',from:{file:'A.java',line:1},to:{file:'B.java',line:3}}];
  const checks = questions({ facts,edges,changed:['A.java'], parsed:[{path:'A.java',hunks:[{lines:[{type:'+',text:'catch (Exception e) {'}]}]}] });
  assert.deepEqual(checks.map(x=>x.id), ['JV01','JV02','JV03','JV04','JV05','JV06','JV07']);
  const units = [{covers:['file:A.java']},{covers:['file:Unrelated.java']}];
  attach(units,{checks,edges,gaps:[]});
  assert.match(prompt(units[0]), /CANDIDATE/);
  assert.match(prompt(units[0]), /counter-evidence/);
  assert.equal(prompt(units[1]), '');
  assert.deepEqual(questions({facts:[],edges:[],changed:['X.java'],parsed:[]}),[]);
});
