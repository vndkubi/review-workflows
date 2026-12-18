'use strict';
// Transform only the text already returned by MCP, after all existing caps.
// An explicit envelope distinguishes formatted text from arbitrary source.
const variants = ['dictionary', 'grouped'];
const marker = /^([^:\r\n]+?)([:\-])(\d+)\2(.*)$/u;

function decode({format, text}) {
  if (format === 'original') return text;
  if (format === 'grouped-prefix') {
    const end=text.lastIndexOf('\n',text.lastIndexOf('\n')-1);
    return decode({format:'grouped',text:text.slice(0,end)})+text.slice(end);
  }
  if (format === 'numbered') {
    const [header,...rows] = text.split('\n');
    const width = / lines \d+-(\d+) of \d+: \[N\|code\]$/.exec(header)[1].length;
    return [header.slice(0,-' [N|code]'.length), ...rows.map(row =>
      row.replace(/^(\d+)\|/, (_,n)=>n.padStart(width)+'| '))].join('\n');
  }
  const lines = text.split('\n');
  const paths = format === 'dictionary' ? JSON.parse(lines.shift()) : null;
  let current;
  const result = [];
  for (const line of lines) {
    if (line === '--') result.push(line);
    else if (paths) {
      const match = /^@(\d+)([:\-].*)$/u.exec(line);
      result.push(paths[match[1]] + match[2]);
    } else if (line.startsWith('FILE ')) current = line.slice(5);
    else result.push(current + line);
  }
  return result.join('\n');
}

function compact(text, format) {
  const raw = {format:'original', text};
  if (!variants.includes(format) || !text || text.includes('\r')) return raw;
  const ids = new Map(), rows = [];
  let last;
  for (const line of text.split('\n')) {
    if (line === '--') { rows.push(line); continue; }
    const m = marker.exec(line);
    if (!m || /-\d+-/.test(m[1]) || m[1].startsWith('"')) return raw;
    // A delimiter in a git path can be ambiguous. Never reinterpret it as a line.
    const file = m[1], tail = line.slice(file.length);
    if (m[2] === '-' && /^-\d+-[^ ]*[:\-]\d+[:\-]/.test(tail)) return raw;
    if (format === 'dictionary') {
      if (!ids.has(file)) ids.set(file, ids.size);
      rows.push('@'+ids.get(file)+tail);
    } else {
      if (last !== file) rows.push('FILE '+file);
      rows.push(tail);
      last = file;
    }
  }
  if (format === 'dictionary') rows.unshift(JSON.stringify([...ids.keys()]));
  const candidate = {format, text:rows.join('\n')};
  if (Buffer.byteLength(candidate.text) >= Buffer.byteLength(text)) return raw;
  if (decode(candidate) !== text) throw Error('Lossy MCP transformation');
  return candidate;
}


function mode(env=process.env) {
  const flag=env.ARW_MCP_COMPACTION;
  return ['grep','read','both'].includes(flag) ? flag : 'off';
}

function numbered(text) {
  const [header,...rows]=text.split('\n');
  const m=/^.+ \((?:base|head)\) lines (\d+)-(\d+) of (\d+):$/.exec(header);
  if (!m || +m[1]<1 || +m[2]>+m[3] || rows.length!==+m[2]-+m[1]+1 || rows.length>150) return null;
  for (let i=0;i<rows.length;i++) {
    const n=String(+m[1]+i);
    const prefix=n.padStart(m[2].length)+'| ';
    if (!rows[i].startsWith(prefix)) return null;
    rows[i]=n+'|'+rows[i].slice(prefix.length);
  }
  return {format:'numbered',text:[header+' [N|code]',...rows].join('\n')};
}

// Only operate on the original, already capped response. The legacy lean
// benchmark still uses compact() directly, preserving its historical baseline.
function transform(tool,text,flag,error=false,allowPrefix=false) {
  const raw=reason=>({format:'original',text,reason});
  const kind=tool==='arw_scoped_grep'?'grep':tool==='arw_read_lines'?'read':null;
  if (!kind || (flag!=='both' && flag!==kind)) return raw('disabled');
  if (error) return raw('error');
  if (!text || text==='(no matches)') return raw('empty');
  if (text.includes('\r') || text.includes('\0')) return raw('ambiguous');
  if (/\n\.\.\. \(truncated at \d+ chars\)$/.test(text)) {
    if (!allowPrefix || kind!=='grep') return raw('truncated');
    // The last row may end inside a filename, line number or quote. Keep it literal.
    const end=text.lastIndexOf('\n',text.lastIndexOf('\n')-1);
    if(end<=0) return raw('truncated');
    const prefix=transform(tool,text.slice(0,end),flag);
    if(prefix.format!=='grouped') return raw('truncated');
    const result={format:'grouped-prefix',text:prefix.text+text.slice(end)};
    return decode(result)===text ? result : raw('roundtrip');
  }
  try {
    let result;
    if (kind==='grep') {
      for (const line of text.split('\n')) {
        if (line==='--') continue;
        const m=marker.exec(line);
        // A numeric delimiter in the path could otherwise become the line number.
        if (!m || m[1].startsWith('"') || /[:\-]\d+[:\-]/.test(m[2]+m[4])) return raw('ambiguous');
      }
      result=compact(text,'grouped');
    } else result=numbered(text);
    if (!result) return raw('ambiguous');
    if (Buffer.byteLength(result.text)>=Buffer.byteLength(text)) return raw('no_savings');
    if (Buffer.byteLength(JSON.stringify(result.text))>Buffer.byteLength(JSON.stringify(text))) return raw('wire_size');
    if (decode(result)!==text) return raw('roundtrip');
    return result;
  } catch { return raw('roundtrip'); }
}

// Aggregate only counters. No paths, queries, source or per-call identifiers.
function record(totals,tool,before,result,elapsed) {
  if (result.reason==='disabled') return;
  const row=totals[tool]??={calls:0,original_bytes:0,sent_bytes:0,elapsed_ns:0,fallbacks:{}};
  row.calls++;
  row.original_bytes+=Buffer.byteLength(before);
  row.sent_bytes+=Buffer.byteLength(result.text);
  row.elapsed_ns+=Number(elapsed);
  if (result.reason) row.fallbacks[result.reason]=(row.fallbacks[result.reason]||0)+1;
}

module.exports={compact,decode,variants,mode,transform,record};
