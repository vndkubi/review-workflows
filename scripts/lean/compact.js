'use strict';
// Transform only the text already returned by MCP, after all existing caps.
// An explicit envelope distinguishes formatted text from arbitrary source.
const variants = ['dictionary', 'grouped'];
const marker = /^([^:\r\n]+?)([:\-])(\d+)\2(.*)$/u;

function decode({format, text}) {
  if (format === 'original') return text;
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

module.exports = {compact, decode, variants};
