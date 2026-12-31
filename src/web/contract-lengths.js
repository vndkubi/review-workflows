'use strict';
// Look for declarations in a single side of a single hunk. No source execution,
// route inference or assumptions about validators outside the saved patch.
const { parsePatch } = require('../lib/patch');

function extractLengths(patch) {
  const out = [];
  if (patch.split('\n',50001).length > 50000) return [];
  for (const f of parsePatch(patch)) {
    if (f.binary) continue;
    for (const side of ['base','head']) {
      const file = side === 'base' ? f.old_path : f.path;
      const key = side === 'base' ? 'old_line' : 'new_line';
      if (!file || file.length > 512 || /[\x00-\x1f]/.test(file)) continue;
      for (const hunk of f.hunks) {
        const rows = hunk.lines.filter(l => l[key] != null);
        const emit = (i,end,field,min,max) => {
          if (typeof field !== 'string' || !/^[a-zA-Z_]\w{0,79}$/.test(field) || !/^(0|[1-9]\d{0,6})$/.test(min) ||
              !/^(0|[1-9]\d{0,6})$/.test(max) || +min > +max) return;
          if (!rows.slice(i,end).some(r=>r.type !== ' ')) return;
          out.push({side,file,line:rows[i][key],end:rows[end-1][key],field,min:+min,max:+max});
        };
        if (file.endsWith('.html')) htmlInputs(rows,emit);
        if (file.endsWith('.ts')) formRules(rows,emit);
        if (/\.ya?ml$/.test(file)) yamlProperties(rows,emit);
        if (out.length > 200) return [];
      }
    }
  }
  return out;
}

function htmlInputs(rows,emit) {
  rows.forEach(({text},i) => {
    if (text.length > 4096 || !/^\s*<input\s[^<>]*>\s*$/.test(text)) return;
    const attrs = new Map();
    let rest = text.trim().slice(6,-1).replace(/\/$/, '');
    while (rest.trim()) {
      const m = rest.match(/^\s+([^\s="'<>]+)(?:=(["'])(.*?)\2)?/);
      if (!m || attrs.has(m[1])) return;
      attrs.set(m[1],m[3]);
      rest = rest.slice(m[0].length);
    }
    if (attrs.has('name') && (!attrs.has('type') || ['text','tel'].includes(attrs.get('type')))) {
      emit(i,i+1,attrs.get('name'),attrs.get('minlength'),attrs.get('maxlength'));
    }
  });
}

function formRules(rows,emit) {
  const groups = new Map();
  rows.forEach(({text},i) => {
    const m = text.match(/^\s*(minLength|maxLength)\(\s*(\w+)\.(\w+)\s*,(.*)$/);
    if (!m) return;
    const name = m[2]+'.'+m[3];
    if (!groups.has(name)) groups.set(name,[]);
    groups.get(name).push({i,field:m[3],kind:m[1],n:m[4].match(/^\s*(\d+)\s*\);?\s*$/)?.[1]});
  });
  for (const items of groups.values()) {
    const [a,b] = items;
    if (items.length !== 2 || a.kind === b.kind || b.i !== a.i+1) continue;
    const [min,max] = a.kind === 'minLength' ? [a,b] : [b,a];
    emit(a.i,b.i+1,a.field,min.n,max.n);
  }
}

function yamlProperties(rows,emit) {
  rows.forEach(({text},i) => {
    const prop = text.match(/^( +)(\w+):\s*$/);
    if (!prop) return;
    const indent = prop[1]+'  ', attrs = new Map();
    let end = i+1;
    for (; end < rows.length && rows[end].text.startsWith(indent); end++) {
      const m = rows[end].text.slice(indent.length).match(/^(title|example|description|type|minLength|maxLength|pattern): +(.+)$/);
      if (!m || attrs.has(m[1])) return;
      attrs.set(m[1],m[2].trim());
    }
    if (attrs.get('type') === 'string') emit(i,end,prop[2],attrs.get('minLength'),attrs.get('maxLength'));
  });
}

module.exports = { extractLengths };
