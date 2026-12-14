'use strict';

function mode(env=process.env) {
  return ['shadow','on'].includes(env.ARW_JSON_RECOVERY) ? env.ARW_JSON_RECOVERY : 'off';
}

// Only called after the normal parser rejects the response. No rewriting
// inside the first object, even for whitespace or escaped strings.
function recover(text) {
  let s=String(text||'').replace(/^\uFEFF/,'').trim();
  const fence=s.match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/);
  if (fence) s=fence[1].trim();
  if (!s.startsWith('{')) return null;
  const stack=[];
  try {
    for (let i=0;i<s.length;i++) {
      const c=s[i];
      if (c==='"') {
        const start=i;
        while (++i<s.length && s[i]!=='"') if (s[i]==='\\') i++;
        if (i>=s.length) return null;
        let j=i+1;
        while (j<s.length && /\s/.test(s[j])) j++;
        if (s[j]===':') {
          const keys=stack.at(-1), key=JSON.parse(s.slice(start,i+1));
          if (!keys || keys.has(key)) return null;
          keys.add(key);
        }
      } else if (c==='{' || c==='[') {
        if (stack.length>=128) return null;
        stack.push(c==='{'?new Set():null);
      } else if (c==='}' || c===']') {
        if ((stack.pop()===null)!==(c===']')) return null;
        if (!stack.length) {
          const tail=s.slice(i+1).replace(/[ \r\n\t]/g,'');
          if (!/^[}\]]{1,8}$/.test(tail)) return null;
          return {value:JSON.parse(s.slice(0,i+1)),removed_chars:tail.length};
        }
      }
    }
  } catch { return null; }
  return null;
}
module.exports={mode,recover};
