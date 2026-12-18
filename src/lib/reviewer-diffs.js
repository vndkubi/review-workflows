'use strict';
const tool={
  name:'arw_diff_batch',
  description:'Read 1-4 frozen file diffs in order. Start at offset 0. Repeat partial items with next as offset until complete. Errors are per item.',
  inputSchema:{type:'object',required:['items'],additionalProperties:false,properties:{
    items:{type:'array',minItems:1,maxItems:4,items:{type:'object',additionalProperties:false,
      required:['path'],properties:{path:{type:'string'},offset:{type:'integer',minimum:0}}}}
  }}
};

function index(patch) {
  const byPath=new Map();
  for(const text of patch.split(/(?=^diff --git )/m)) {
    if(!text.startsWith('diff --git ')) continue;
    const [file]=require('./patch').parsePatch(text);
    const header=text.split('\n',1)[0].replace(/\r$/,'');
    const names=[file.path,file.old_path].filter(Boolean).map(x=>x.replace(/\t$/,''));
    if(!names.length) {
      const same=header.match(/^diff --git a\/(.+) b\/\1$/);
      if(same) names.push(same[1]);
    }
    for(const name of new Set(names)) byPath.set(name,byPath.has(name)?null:text);
  }
  return byPath;
}

function batch(byPath,items,id,safe) {
  if(!Array.isArray(items)||items.length<1||items.length>4) return {error:'Expected 1-4 items'};
  const rows=items.map(()=>({status:'invalid'}));
  const fits=()=>Buffer.byteLength(JSON.stringify({jsonrpc:'2.0',id,
    result:{content:[{type:'text',text:JSON.stringify(rows)}]}}))<=32768;
  // Reserve room for every independent result before allocating text.
  const valid=[];
  for(const [i,item] of items.entries()) {
    const path=item?.path, offset=item?.offset===undefined?0:item.offset;
    if(!path || safe(path)!==path || !Number.isSafeInteger(offset) || offset<0) continue;
    const text=byPath.get(path);
    if(!text) { rows[i]={status:text===null?'ambiguous':'missing'}; continue; }
    if(offset>=text.length || /[\udc00-\udfff]/.test(text[offset])) continue;
    rows[i]={status:'partial',next:offset,text:''};
    valid.push({i,text,offset});
  }
  for(const {i,text,offset} of valid) {
    let lo=offset,hi=Math.min(text.length,offset+32768);
    const put=end=>{
      rows[i]={status:end===text.length?'complete':'partial',...(end<text.length?{next:end}:{}),text:text.slice(offset,end)};
    };
    put(hi);
    if(fits()) continue;
    while(lo<hi) {
      const mid=Math.ceil((lo+hi)/2);
      put(mid);
      if(fits()) lo=mid; else hi=mid-1;
    }
    if(lo>offset && /[\ud800-\udbff]/.test(text[lo-1])) lo--;
    put(lo);
  }
  return fits()?{text:JSON.stringify(rows)}:{error:'Batch envelope too large'};
}
module.exports={tool,index,batch};
