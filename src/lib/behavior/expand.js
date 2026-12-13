'use strict';
const git=require('../git');
const {spawnSync}=require('node:child_process');
// Read the pinned tree even if the working copy is dirty. Search terms select
// candidates only. The compiler must still establish the actual field.
function expand(input,changes,config,gaps){
  const {cwd,base,head,indexed}=input;
  if(!config.expand||!indexed?.length||!cwd||!changes.length)return {};
  const known=new Set(indexed),extra=new Set(),fields=new Set(),types=new Set();
  for(const c of changes){
    const parts=c.field.split('.');
    const term=parts.pop();
    if(/^[a-zA-Z_$][\w$]*$/.test(term))fields.add(term);
    if(parts.length)types.add(parts.at(-1)+'.java');
  }
  if(!fields.size)return {};
  const terms=[...fields].sort();
  if(terms.length>64)gaps.push({reason:'EXPANSION_TERMS_LIMIT',remaining:terms.length-64});
  const trees=[];
  try{
    for(const rev of [base,head]){
      if(!/^[a-f0-9]{40,64}$/.test(rev))throw Error('UNPINNED_EXPANSION');
      const tree=git.treeEntries(cwd,rev);trees.push(tree);
      const r=spawnSync('git',['grep','-z','-l','-I','-w','-F',...terms.slice(0,64).flatMap(s=>['-e',s]),rev,'--','*.java'],
        {cwd,encoding:'utf8',windowsHide:true,timeout:30000,maxBuffer:8*1024*1024,env:{...process.env,GIT_NO_LAZY_FETCH:'1'}});
      if(![0,1].includes(r.status))throw Error('REFERENCE_SEARCH_FAILED');
      for(const item of r.stdout.split('\0')){
        if(!item.startsWith(rev+':'))continue;
        const file=item.slice(rev.length+1);
        if(!known.has(file))extra.add(file);
      }
    }
    if(!extra.size)return {};
    const score=p=>(types.has(p.split('/').at(-1))?0:/\/(input|ui|controller|resource|web|api)\//i.test(p)?1:/\/tests?\//i.test(p)?3:2);
    const eligible=[...extra].filter(f=>!f.includes('/archetype-resources/')&&!/[\r\n]/.test(f)&&trees.every(t=>!t.has(f)||t.get(f).bytes<=1048576))
      .sort((a,b)=>score(a)-score(b)||a.localeCompare(b,'en'));
    const selected=eligible.slice(0,Math.min(32,config.visits));
    if(selected.length<extra.size)gaps.push({reason:'READER_FRONTIER',remaining:extra.size-selected.length,examples:eligible.slice(selected.length,selected.length+4)});
    const support=indexed.filter(f=>types.has(f.split('/').at(-1))).slice(0,16);
    function compile(rev,tree){
      const files=[...selected,...support].filter(f=>tree.has(f));
      if(!files.length)return [];
      const g=require('../java-diff').snapshot(cwd,rev,files,dir=>require('../java-ast').javaCallGraph(dir,files,{
        env:{...process.env,ARW_JAVA_HOME:input.jdkHome||process.env.ARW_JAVA_HOME,ARW_INDEX_CACHE:'off',ARW_JAVA_ANALYSIS_LEVEL:'diff'},classpath:''}));
      if(!g.analysis?.program)throw Error('READER_INDEX_UNAVAILABLE');
      if(g.parseErrors.length||g.analysis.gaps.length)gaps.push({reason:'EXPANSION_PARTIAL',revision:rev,count:g.parseErrors.length+g.analysis.gaps.length});
      return g.analysis.program.filter(m=>!known.has(m.file));
    }
    return {extra:selected.length,previous:compile(base,trees[0]),current:compile(head,trees[1])};
  }catch(e){gaps.push({reason:'EXPANSION_FAILED',detail:/^[A-Z_]+$/.test(e.message)?e.message:'INDEX_UNAVAILABLE'});return {};}
}
module.exports={expand};
