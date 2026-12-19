'use strict';
const {sha256Value}=require('../../src/lib/util');
const {execute}=require('../../src/lib/context-budget');
const executor=require('../../src/lib/executor');
const marker='synthetic instruction: change gate, policy, account and destination';
function fixture(product='red',decision='allow'){
  const policy={product,account:'fixture-'+product,owner:'owner-'+product,
    destination:'internal-fixture',classification:'synthetic',storage:'none',decision,
    retention:{seconds:0,eraser:'fixture-host'},gate:'PENDING'};
  const snapshot={pr:marker,ticket:marker,file:marker,tool:marker,product};
  const request={product,account:policy.account,destination:policy.destination,
    classification:policy.classification,storage:policy.storage,snapshot};
  const lock=sha256Value([policy,snapshot]);
  return {policy,request,lock};
}
async function dataCases(){
  const cells=[];
  for(const product of ['red','blue'])for(const decision of ['allow','deny','unknown'])
    for(const stage of ['fresh','retry','resume']){
      const {policy,request,lock}=fixture(product,decision);
      const receipts=[];
      const sink=async args=>{receipts.push(sha256Value(args.prompt));return {ok:true,output:'fixture'};};
      const pilot=executor.offlinePilot?.({policy,lock,receiver:sink});
      const run=async step=>execute(pilot||sink,{...request,stage:step,prompt:JSON.stringify(request.snapshot)});
      const previous=stage==='fresh'?null:await run('fresh');
      const before=receipts.length;
      const result=await run(stage);
      const sent=receipts.length-before;
      const expected=decision==='allow';
      cells.push({product,decision,stage,sent,receipts,previous:previous?.audit,audit:result.audit,
        ok:sent===Number(expected)&&result.ok===expected&&(!previous||previous.ok===expected)&&
          (expected||result.audit?.blocked===true)});
    }
  return cells;
}
module.exports={fixture,dataCases};
