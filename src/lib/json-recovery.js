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
  return scan(s,false);
}

// After a code citation only an array delimiter is legal. Accept a
// single extra brace before ] or the same damaged separator in a
// citation and its verification copy. Never combine recovery modes.
function reviewerEvidence(text) {
  return scan(String(text || '').trim(),true);
}

function citationLevel(stack) {
  const field = i => stack[i] && [...stack[i]].at(-1);
  if (stack[1] !== null || field(0) !== 'findings') return null;
  if (stack.length === 4 && field(2) === 'evidence' && stack[3] === null) return 'primary';
  if (stack.length === 5 && field(2) === 'verification' && field(3) === 'evidence' && stack[4] === null) return 'verification';
  return null;
}

// Seen on apache/camel#32135. Join a complete evidence array only to
// the exact runtime metadata suffix. Scan the joined object for duplicate
// keys, including escaped spellings. Never discard a field or a second value.
function rebuttal(text, known) {
  if (!known) return null;
  const s=String(text).trim();
  const suffix=','+JSON.stringify(known).slice(1);
  if (!s.endsWith(']}'+suffix)) return null;
  const joined=s.slice(0,-suffix.length-1)+suffix;
  return scan(joined,false,true);
}

function scan(s, evidenceOnly, joined=false) {
  if (!s.startsWith('{')) return null;
  const stack=[];
  let extra=-1, lastObject=-1;
  const pair=[];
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
        if (c==='{') lastObject=i;
        stack.push(c==='{'?new Set():null);
      } else if (c==='}' || c===']') {
        if (evidenceOnly && extra<0 && c==='}' && s[i-1]==='}' && stack.at(-1)===null) {
          const level=citationLevel(stack);
          if (!pair.length && s[i+1]===']' && level==='primary') {
            extra=i;
            continue;
          }
          if (level && pair.length<2 && s.slice(i+1,i+3)===',{') {
            const text=s.slice(lastObject,i), ev=JSON.parse(text);
            if (ev.kind!=='code' || typeof ev.quote!=='string') return null;
            if (pair.length && (pair[0].owner!==stack[2] || pair[0].level===level || pair[0].text!==text)) return null;
            pair.push({owner:stack[2],level,text,at:i});
            continue;
          }
        }
        if ((stack.pop()===null)!==(c===']')) return null;
        if (!stack.length) {
          if (evidenceOnly) {
            if (i!==s.length-1) return null;
            if (pair.length===2) {
              const [a,b]=pair;
              const value=JSON.parse(s.slice(0,a.at)+s.slice(a.at+1,b.at)+s.slice(b.at+1));
              return {value,removed_chars:2,strategy:'paired_evidence_braces'};
            }
            if (extra<0) return null;
            const left=s.slice(0,extra), right=s.slice(extra+1);
            const value=JSON.parse(left+right);
            // Locate the affected array using a separate parse. Only the
            // untouched original bytes minus the extra brace are returned.
            const probe=JSON.parse(left+',null'+right);
            if (!Array.isArray(value.findings)) return null;
            const hit=value.findings.findIndex((f,j)=>Array.isArray(f?.evidence) &&
              probe.findings[j].evidence?.length===f.evidence.length+1);
            const last=value.findings[hit]?.evidence?.at(-1);
            if (last?.kind!=='code' || typeof last.quote!=='string') return null;
            return {value,removed_chars:1,strategy:'extra_evidence_brace'};
          }
          if (joined) {
            if (i!==s.length-1) return null;
            const value=JSON.parse(s);
            if (!Array.isArray(value.evidence) || !value.evidence.length) return null;
            return {value,removed_chars:1,strategy:'rebuttal_metadata'};
          }
          const tail=s.slice(i+1).replace(/[ \r\n\t]/g,'');
          if (!/^[}\]]{1,8}$/.test(tail)) return null;
          return {value:JSON.parse(s.slice(0,i+1)),removed_chars:tail.length};
        }
      }
    }
  } catch { return null; }
  return null;
}
module.exports={mode,recover,reviewerEvidence,rebuttal};
