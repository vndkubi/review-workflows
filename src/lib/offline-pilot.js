'use strict';
// A closed test transport for synthetic data. No provider client, URL, command
// or workspace path comes from a job. The caller supplies the trusted policy,
// its frozen snapshot binding and an in-process fake receiver.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawnSync}=require('node:child_process');
const {sha256Value}=require('./util');

function admit(policy,lock,args) {
  if(!policy||typeof policy.product!=='string'||!policy.product.trim()||policy.decision!=='allow'||
     policy.owner!=='owner-'+policy.product||policy.gate!=='PENDING'||
     policy.account!=='fixture-'+policy.product||policy.storage!=='none'||
     policy.classification!=='synthetic'||policy.destination!=='internal-fixture'||
     policy.retention?.seconds!==0||policy.retention?.eraser!=='fixture-host') return false;
  const snapshot=args?.snapshot;
  return ['fresh','retry','resume'].includes(args?.stage)&&
    ['product','classification','account','destination','storage'].every(k=>args[k]===policy[k])&&
    snapshot?.product===policy.product&&Object.keys(snapshot).length===5&&
    ['pr','ticket','file','tool'].every(k=>typeof snapshot[k]==='string')&&
    lock===sha256Value([policy,snapshot]);
}

// Fixed reader with no model client. The Node permission model restricts
// filesystem access for this trusted helper. It is not a network sandbox.
const reader=`
  const fs=require('node:fs'),path=require('node:path');
  const snapshot=process.argv[1],scratch=process.cwd();
  const has=(scope,p)=>process.permission.has(scope,p);
  if(!has('fs.read',snapshot)||has('fs.write',snapshot)||has('fs.read',path.dirname(snapshot))||
    has('fs.write',path.dirname(scratch))||has('child')||has('worker'))process.exit(2);
  const input=fs.readFileSync(snapshot,'utf8');
  fs.writeFileSync('evidence.json',JSON.stringify({session:process.env.SESSION,bytes:input.length}));
  process.stdout.write(input);
`;
function readSnapshot(dir,session,snapshot) {
  const file=path.join(dir,'snapshot.json'),cwd=path.join(dir,'scratch');
  const home=path.join(cwd,'home'),tmp=path.join(cwd,'temp');
  fs.mkdirSync(home,{recursive:true});
  fs.mkdirSync(tmp);
  fs.writeFileSync(file,JSON.stringify(snapshot),{flag:'wx'});
  const permission=process.allowedNodeEnvironmentFlags.has('--permission')?'--permission':'--experimental-permission';
  const child=spawnSync(process.execPath,[permission,'--allow-fs-read='+file,
    '--allow-fs-write='+cwd,'-e',reader,file],{cwd,encoding:'utf8',windowsHide:true,timeout:10000,
    env:{HOME:home,USERPROFILE:home,TEMP:tmp,TMP:tmp,TMPDIR:tmp,SESSION:session}});
  if(child.status!==0) throw Error('Reader unavailable');
  const evidence=JSON.parse(fs.readFileSync(path.join(cwd,'evidence.json'),'utf8'));
  if(evidence.session!==session||evidence.bytes!==child.stdout.length)throw Error('Missing receipt');
  return JSON.parse(child.stdout);
}
function offlinePilot({policy,lock,receiver,scratch=os.tmpdir()}={}) {
  const frozen=structuredClone(policy);
  return async input=>{
    const audit={policy:frozen?sha256Value(frozen):null,blocked:true,grants:[]};
    const stop=reason=>({ok:false,error_class:'config',audit:{...audit,reason}});
    if(!admit(frozen,lock,input))return stop('POLICY_BLOCKED');
    if(typeof receiver!=='function')return stop('GATEWAY_UNAVAILABLE');
    let dir,result;
    try {
      dir=fs.mkdtempSync(path.join(scratch,'arw-pilot-'));
      const session=path.basename(dir);
      const snapshot=readSnapshot(dir,session,input.snapshot);
      if(!admit(frozen,lock,{...input,snapshot})) result=stop('SNAPSHOT_DRIFT');
      else {
        Object.assign(audit,{session,identity:frozen.account,destination:frozen.destination,
          gate:frozen.gate,grants:['snapshot:read','scratch:write'],blocked:false});
        const reply=await receiver({account:frozen.account,destination:frozen.destination,prompt:JSON.stringify(snapshot)});
        result=reply?.ok===true?{ok:true,output:reply.output,audit}:stop('RECEIVER_FAILED');
      }
    } catch {
      result=stop(audit.blocked?'READER_UNAVAILABLE':'RECEIVER_INTERRUPTED');
    } finally {
      if(dir) {
        try {
          fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});
          result.audit.cleaned=!fs.existsSync(dir);
        } catch {
          result=stop('ERASURE_FAILED');
        }
      }
    }
    return result;
  };
}
module.exports={offlinePilot};
