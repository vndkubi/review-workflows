'use strict';
// Display only. Record acceptance always uses the canonical review schema.
const {isDeepStrictEqual}=require('node:util');
const legend='Shapes (values only): closed objects, keys required except ? suffix (omit suffix in output), @name references a type, [T] arrays. Constraints use JSON Schema.\n';
const identifier=/^[a-zA-Z_]\w*$/;
const primitives=new Set(['string','integer','boolean','number']);
function encode(node) {
  if(node.$ref) return '@'+node.$ref.slice('#/$defs/'.length);
  if(node.type==='array') {
    const items=encode(node.items);
    return Object.keys(node).length===2?[items]:{type:'array',items,minItems:node.minItems};
  }
  if(node.type==='object' && node.additionalProperties===false) {
    const {required,properties}=node;
    const order=[...required,...Object.keys(properties).filter(k=>!required.includes(k))];
    return Object.fromEntries(order.map(k=>{
      if(!identifier.test(k)||k==='type'||k==='enum') throw Error('Ambiguous schema key');
      return [required.includes(k)?k:k+'?',encode(properties[k])];
    }));
  }
  if(primitives.has(node.type)&&Object.keys(node).length===1) return node.type;
  if((node.enum||primitives.has(node.type))&&Object.keys(node).every(k=>
    ['type','enum','minLength','minimum','pattern'].includes(k))) return node;
  throw Error('Unsupported schema keyword');
}
function expand(value,defs) {
  if(typeof value==='string') {
    if(primitives.has(value)) return {type:value};
    const name=value.slice(1);
    if(value[0]!=='@'||!identifier.test(name)||!Object.hasOwn(defs,name)) throw Error('Unknown type');
    return {$ref:'#/$defs/'+name};
  }
  if(Array.isArray(value)) return {type:'array',items:expand(value[0],defs)};
  if(value.type==='array') return {...value,items:expand(value.items,defs)};
  if(value.type||value.enum) return value;
  const properties=Object.fromEntries(Object.entries(value).map(([k,v])=>[k.replace(/\?$/,''),expand(v,defs)]));
  return {type:'object',additionalProperties:false,required:Object.keys(value).filter(k=>!k.endsWith('?')),properties};
}
function decode(text) {
  const defs=JSON.parse(text.slice(legend.length));
  return Object.fromEntries(Object.entries(defs).map(([k,v])=>[k,expand(v,defs)]));
}
function render(defs) {
  const original=JSON.stringify({$defs:defs});
  try {
    const text=legend+JSON.stringify(Object.fromEntries(Object.entries(defs).map(([k,v])=>[k,encode(v)])));
    if(Buffer.byteLength(text)<Buffer.byteLength(original)&&isDeepStrictEqual(decode(text),defs)) return text;
  } catch { /* Unknown vocabulary or reference. Render the original definitions. */ }
  return original;
}
module.exports={render,decode};
