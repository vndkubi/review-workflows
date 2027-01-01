'use strict';
const {parsePatch} = require('../lib/patch');

// The index stays coordinate-only. Scan the verified bytes for a single
// unquoted Java path and decode just that file, even in a very large PR.
function addedLines(raw,file,start,end) {
  if (typeof file !== 'string' || !/^[\w.$/-]+\.java$/.test(file) ||
      file.split('/').some(part=>!part || part==='.' || part==='..') ||
      !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start<1 || end<start || end-start>=40) throw Error();
  const boundary = Buffer.from('\ndiff --git ');
  const marker = Buffer.from('\n+++ b/'+file+'\n');
  const target = Buffer.from(' b/'+file+'\n');
  let selected;
  for (let at=0; at<raw.length;) {
    const next = raw.indexOf(boundary,at);
    const part = raw.subarray(at,next<0 ? raw.length : next+1);
    at += part.length;
    const hunk = part.indexOf('\n@@ ');
    const header = part.subarray(0,hunk<0 ? part.length : hunk+1);
    const destination = header.subarray(0,header.indexOf(10)+1).includes(target);
    const matches = header.includes(marker);
    if (!destination && !matches) continue;
    // Reject contradictory headers, even if only one copy has a hunk.
    if (selected || hunk<0 || !destination || !matches ||
        header.toString('utf8').match(/^\+\+\+ /gm)?.length!==1) throw Error();
    selected = part;
  }
  if (!selected) throw Error();
  const text = selected.toString('utf8');
  if (/[\u0000\uFFFD]/.test(text) || text.includes('\n\\ No newline at end of file')) throw Error();
  // Match the CR handling of the line index. parsePatch removes one CR.
  const [entry] = parsePatch(text.replace(/\r\n/g,'\r\r\n'));
  if (entry?.path!==file || entry.binary) throw Error();
  const headers = [...text.matchAll(/^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/gm)];
  if (headers.length!==entry.hunks.length) throw Error();
  const lines = [];
  let last = 0;
  for (const [i,hunk] of entry.hunks.entries()) {
    let before = 0, after = 0;
    for (const row of hunk.lines) {
      if (row.type!=='+') before++;
      if (row.type==='-') continue;
      if (row.new_line<=last) throw Error();
      last = row.new_line;
      after++;
      if (last<start || last>end) continue;
      if (row.type!=='+' || last!==start+lines.length) throw Error();
      lines.push(row.text);
    }
    if (before!==Number(headers[i][1] ?? 1) || after!==Number(headers[i][2] ?? 1)) throw Error();
  }
  if (lines.length!==end-start+1 || Buffer.byteLength(JSON.stringify(lines))>16384) throw Error();
  return lines;
}

module.exports = {addedLines};
