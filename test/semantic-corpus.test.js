'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {compareResults}=require('../scripts/compare-semantic');
const change={category:'STATE_ADDED',head:{file:'A.java',line:1,field:'A.flag',expression:'BOOLEAN_LITERAL:true'}};
const sample=(overrides={})=>({scope:'fixture',split:'development',config:{jdk:25},
  rows:[{id:'sample',base:'base',head:'head',scope_hash:'scope',changes:[change],total_ms:10,peak_node_rss_kb:100,...overrides}]});
test('paired comparison retains multiplicity, budgets and blocked cases',()=>{
  const c=compareResults(sample(),sample({total_ms:12,peak_node_rss_kb:130,changes:[change,change]}));
  assert.equal(c.rows[0].added.length,1);
  assert.equal(c.metrics.total_ms.within_budget,true);
  assert.equal(c.metrics.peak_node_rss_kb.within_budget,false);
  assert.deepEqual(compareResults(sample(),sample({blocked:true})).metrics,{});
  assert.throws(()=>compareResults(sample(),sample({head:'stale'})),/Unpaired/);
  assert.throws(()=>compareResults(sample(),sample({scope_hash:'drift'})),/Different files/);
  assert.throws(()=>compareResults(sample(),{...sample(),config:{jdk:11}}),/Incompatible/);
});
