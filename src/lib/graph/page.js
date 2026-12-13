'use strict';
const {sha256}=require('../util');
const limit=16000;
// A large response becomes a stream of typed records. Never split a record.
function page(result,key,cursor) {
 const raw=JSON.stringify(result);
 if(!cursor&&raw.length<=limit)return raw;
 const digest=sha256(key+'\n'+raw);
 const start=cursor?Number(cursor.split('.')[0]):0;
 const token=i=>i+'.'+sha256(digest+':'+i);
 if(!Number.isSafeInteger(start)||start<0||(cursor&&cursor!==token(start)))throw Error('Invalid or stale cursor');
 const {revision,scope,execution,search_status,root,coverage,...rest}=result;
 const out={revision,scope,execution,search_status,root:root&&{id:root.id},coverage:{status:coverage?.status},
   truncated:true,cuts:[{reason:'RESPONSE_SIZE_LIMIT'}],records:[]};
 const entries=Object.entries({...rest,gaps:coverage?.gaps||[]}).flatMap(([collection,v])=>
   (Array.isArray(v)?v:[v]).map(value=>({collection,value})));
 if(start>=entries.length&&cursor)throw Error('Invalid cursor');
 let size=JSON.stringify(out).length+128;
 if(size>limit-300)throw Error('Oversized graph identity');
 for(let i=start;i<entries.length;i++){
   let record=entries[i],len=JSON.stringify(record).length+1;
   if(size+len>limit){
     if(out.records.length){out.next_cursor=token(i);break;}
     record={collection:record.collection,id:String(record.value?.id||i).slice(0,80),omitted:true,reason:'RESPONSE_SIZE_LIMIT'};
     len=JSON.stringify(record).length+1;
   }
   out.records.push(record);size+=len;
 }
 return JSON.stringify(out);
}
module.exports={page};
