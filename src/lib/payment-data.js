'use strict';
// Minimize data sent to a worker. A row can associate a PAN with other values
// whose column names or labels are absent. Withhold the whole row, not digits.
const MASK = '[REDACTED:payment]';
const activeJob = new (require('node:async_hooks').AsyncLocalStorage)();
// Only the driver knows which packet paths belong to this job. In the
// detection copy replace just the generated directory ID, never the run
// root, packet name, or a substring found in arbitrary source text.
function dependencyRows(binding) {
  const rows = new Map();
  const dir = binding?.dir;
  if (!dir || !/(?:^|[\\/])review[\\/]revisions[\\/][a-f0-9]{16}$/.test(dir)) return rows;
  const prefix = '- dependency packet: ';
  for (const file of binding.paths) {
    if (!file.startsWith(dir) || !/^[\\/]packets[\\/]/.test(file.slice(dir.length))) continue;
    rows.set(prefix + file, prefix + dir.slice(0, -16) + 'revision' + file.slice(dir.length));
  }
  return rows;
}
function withPaymentJob(refs, run, dependencies) {
  const ids = new Set((refs || []).map(r => r?.id).filter(id => /^EG-[a-f0-9]{24}$/.test(id)));
  const job = { ids, isolated:false, dependencies:dependencyRows(dependencies) };
  return activeJob.run(job, () => {
    // Decide before rendering so the worker is given usable excerpts and
    // a filtered list rather than losing the entire graph at dispatch.
    job.isolated = (refs || []).some(withholdReference);
    return run();
  });
}
function withholdReference(ref) {
  const row = JSON.stringify(ref);
  return !row || row.includes(MASK) || redactPayment(row).redactions.length > 0;
}
function sourceOnlyJob() {
  return restricted() || Boolean(activeJob.getStore()?.isolated);
}
const PAN = /(?<![A-Za-z0-9])(?:[0-9][\t \u00a0\u2000-\u200a\u202f-]*){11,18}[0-9](?![A-Za-z0-9])/;
const TRACK = /%B[0-9]{12,19}\^|(?:;|(?<![A-Za-z0-9]))[0-9]{12,19}[=Dd][0-9]{4,}/;
const KEY = /\b(?:card[_ -]?(?:holder(?:[_ -]?name)?|number|no|num|exp(?:iry|iration)(?:[_ -]?(?:date|month|year))?|security[_ -]?code|verification[_ -]?(?:value|code))|holder[_ -]?name|name[_ -]?on[_ -]?card|primary[_ -]?account[_ -]?number|pan|cvv2?|cvc2?|cid|cav2|security[_ -]?code|pin(?:[_ -]?block)?|exp(?:iry|iration)?[_ -]?(?:date|month|year)|expiry|expiration|service[_ -]?code|track[_ -]?[12](?:[_ -]?data)?)\b/gi;
const CSV = /[,;\t|]/;
const COLUMN = new RegExp('^(?:' + KEY.source + ')$', 'i');
// Match only a complete movement directive or method call, including the
// JSON string form used for source rows. Keep the rest of the row in scope.
const SPATIAL_PAN = /\b(?:camera|viewport|canvas|map)(?:[ \t]+pan[ \t]*:|\.pan\()[ \t]*(\\?"|')(?:left|right|up|down|north|south|east|west)\1[ \t]*\)?;?[ \t]*(?=$|"[ \t]*[,\]}])/gi;
function spatialField(match) {
  if (match.includes('(') !== match.includes(')')) return match;
  return match.replace(/\bpan\b/i, 'move');
}

// A repair can put an entire source excerpt in one JSON string. Only
// recognize escaped line endings inside a complete, decodable string.
// Change the field-detection view only. serializedRisk still checks the
// original decoded lines together, including concatenated values.
function spatialFields(raw) {
  const fields = raw.replace(SPATIAL_PAN, spatialField);
  if (!/\\(?:[nr]|u000[aAdD])/.test(fields)) return fields;
  const parts = [];
  let offset = 0;
  for (const [start, end] of quotedRanges(fields)) {
    if (end >= fields.length) break;
    const token = fields.slice(start, end);
    if (!/\bpan\b/i.test(token)) continue;
    let value;
    try { value = JSON.parse('"' + token + '"'); }
    catch { continue; }
    if (!/[\r\n]/.test(value)) continue;
    // Consume escaped backslashes in pairs so a literal "\\n" stays literal.
    let lineStart = 0;
    parts.push(fields.slice(offset, start));
    for (const escape of token.matchAll(/\\(?:u000[aAdD]|.)/g)) {
      if (!/^\\(?:[rn]|u000[aAdD])$/.test(escape[0])) continue;
      parts.push(token.slice(lineStart, escape.index).replace(SPATIAL_PAN, spatialField), escape[0]);
      lineStart = escape.index + escape[0].length;
    }
    parts.push(token.slice(lineStart));
    offset = end;
  }
  return parts.join('') + fields.slice(offset);
}

function fieldRisk(line) {
  let hasLabel = false;
  const inputValue = /\bvalue\s*=/i.test(line);
  const argument = line.includes('(');
  for (const m of line.matchAll(KEY)) {
    hasLabel = true;
    const tail = line.slice(m.index + m[0].length);
    const bound = argument ? tail.replace(/^["'\\\]]+\s*,/, ':') : tail;
    if (/^["'\\\]]*\s*[:=(]\s*(?:[>|][-+]?)?\s*$/.test(bound) || /^>\s*$/.test(tail)) return 'next';
    if (/^["'\\\]]*\s*[:=(]\s*["'\x60\\\d]/.test(bound) ||
        /^\s+(?:is\s+)?\d/i.test(tail) || /^>[^<]/.test(tail) ||
        (inputValue && /^(?:["']|\s)/.test(tail)) ||
        (/holder|name[_ -]?on/i.test(m[0]) && /^\s*(?:[:=]|!=)\s*\S/.test(tail) &&
         !/^\s*[!=]==?\s*null\s*\)/.test(tail))) return 'value';
  }
  // A reference such as "For a FLOW pin ..." is not a PIN column.
  if (hasLabel && CSV.test(line) && !/[=(){}]/.test(line)) {
    const cells = line.replace(/^\s*[+-]/, '').split(CSV);
    if (cells.some(c => COLUMN.test(c.trim().replace(/^["']|["']$/g, '')))) return 'csv';
  }
  return null;
}

// Inspect a normalized view only. Preserve the original bytes of unmasked
// lines, including diff prefixes, indentation and line terminators.
function logicalLine(row) {
  // Runtime-generated references sometimes contain a run of decimal digits.
  // Ignore only exact IDs assigned to this job in the detection copy. Keep
  // checking the raw row, and never trust ID-like text from the prompt.
  const refs = activeJob.getStore()?.ids;
  if (refs?.size && row.includes('EG-')) {
    row = row.replace(/\bEG-[a-f0-9]{24}\b/g, id => refs.has(id) ? 'EG-ref' : id);
  }
  return row.replace(/^\s*(?:[+-]\s*)?(?:\d+\s*\|\s*)?/, '')
    .replace(/%([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h,16)))
    .replace(/\\x([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h,16)))
    .replace(/\\u([0-9a-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h,16)))
    .replace(/&nbsp;|&#(?:x([\da-f]{1,6})|(\d{1,7}));/gi, (s,hex,decimal) => {
      if (!hex && !decimal) return ' ';
      const cp = hex ? parseInt(hex,16) : Number(decimal);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : s;
    })
    .normalize('NFKC')
    // Only digit counts matter here. Never rewrite unmasked source bytes.
    .replace(/(?![0-9])\p{Nd}/gu, '0')
    .replace(/\p{Cf}/gu, '')
    .replace(/\p{Pd}/gu, '-')
    .replace(/(?<=\d)["']\s*\+\s*["'](?=\d)/g, '')
    .replace(/\bcc-csc\b/gi, 'cvv')
    .replace(/<\/label>\s*<(?:span|output|div|strong|code)\b[^>]*>/gi, ':')
    .replace(/\bcard[_ -]?(?=(?:cvv2?|cvc2?|cid|cav2)\b)/ig, '')
    .replace(/(\d)\.(?=\d)/g, '$1 ')
    // Keep long hex digests intact during the extra embedded-number check.
    // The original line is still inspected for PAN and track data.
    .replace(/\b[a-f\d]{40,}\b|(?<!\d)\d{12,19}(?!\d)/gi, v => v.length >= 40 ? v : ' '+v+' ')
    .replace(/\bset(?=[A-Z][a-zA-Z0-9]*\s*\()/g, '')
    .replace(/\bcard\.(?=verification|security|holder|expiry|expiration)/ig, 'card');
}

// Only strip presentation prefixes here. Indentation belongs to the value.
function sourceRow(raw) {
  return raw.replace(/^(?:[+-]\s*\d+\||\s*\d+\|) ?|^[+-]/, '');
}

function arrayContinues(state, line) {
  for (let i=0; i<line.length; i++) {
    const c = line[i];
    if (state.quote) {
      if (c === '\\') i++;
      else if (c === state.quote) state.quote = '';
    } else if (c === '"' || c === "'") state.quote = c;
    else if (c === '[') state.depth++;
    else if (c === ']' && --state.depth === 0) return false;
  }
  return true;
}

// A displayed line may be only one fragment of a labeled field.
function fieldSpan(line, source, next, listItem) {
  const indent = source.search(/\S/);
  for (const m of line.matchAll(KEY)) {
    const tail = line.slice(m.index + m[0].length);
    if (line[m.index-1] === '<' && /^\s*>/.test(tail)) {
      const closing = '</'+m[0].toLowerCase()+'>';
      if (!tail.toLowerCase().includes(closing)) return {closing};
    }
    if (/^["']*\s*[:=]\s*\[/.test(tail)) return {depth:0, start:tail.slice(tail.indexOf('['))};
    if (/^["']*\s*:\s*[>|][-+]?\s*$/.test(tail)) return {indent};
  }
  if (next && line.startsWith('[')) return {depth:0, start:line};
  if (next && listItem) return {list:true, indent:Math.max(0,indent-1)};
  return null;
}

// A repair envelope can contain another JSON document as a string.
// Decode for detection only. Rewriting a substring would invalidate the
// envelope's source offsets, so withhold the entire physical row on a hit.
function* quotedRanges(row) {
  for (let i = 0; i < row.length; i++) {
    if (row[i] !== '"') continue;
    const start = ++i;
    while (i < row.length && row[i] !== '"') {
      i += row[i] === '\\' ? 2 : 1;
    }
    yield [start, i];
  }
}

function serializedRisk(row, depth) {
  const breaks = /\\(?:[nr]|u000[aAdD])/;
  if (!breaks.test(row) || !row.includes('"')) return false;
  if (depth >= 3) return true;
  // Parsing the object would lose duplicate keys and reject incomplete
  // answers. Inspect each quoted token, including the last unfinished one.
  for (const [start, end] of quotedRanges(row)) {
    const token = row.slice(start, end);
    if (!breaks.test(token)) continue;
    let value;
    try { value = JSON.parse('"' + token + '"'); }
    catch { return true; } // Ambiguous escape in a multiline string.
    if (serializedRisk(value, depth + 1)) return true;
    if (/[\r\n]/.test(value) && scanPayment(value, false).redactions.length) return true;
  }
  return false;
}

function redactPayment(input) {
  return scanPayment(input, true);
}

function scanPayment(input, inspectJson) {
  const dependencies = activeJob.getStore()?.dependencies;
  const counts = new Map();
  const rows = String(input ?? '').split(/(\r\n|\n|\r)/);
  let csv = false, next = false, insert = false, sql = false, card = false;
  let span = null, quotedCell = false, continuation = false;
  let copyHeader = null, copyRows = false;
  let fragments = [], digits = 0;
  function hide(i, kind) {
    if (rows[i] === MASK) return;
    counts.set(kind, (counts.get(kind) || 0) + 1);
    rows[i] = MASK;
  }
  for (let i=0; i<rows.length; i+=2) {
    const raw = dependencies?.get(rows[i]) ?? rows[i];
    const line = logicalLine(raw);
    if (!line.trim() || line === MASK) continue;
    const source = sourceRow(raw);
    // SQL dumps put labels in a COPY statement, possibly many lines
    // before the selected row. Missing column lists give no safe schema.
    if (copyRows) {
      if (raw === '\\.') copyRows = false;
      else hide(i,'payment-field');
      continue;
    }
    if (/^\\?COPY\s+/i.test(line)) copyHeader = { columns:false, sensitive:false, from:false };
    if (copyHeader) {
      const h = copyHeader;
      if (!h.from && line.split(/\bFROM\b/i,1)[0].includes('(')) h.columns = true;
      if (line.match(KEY)) h.sensitive = true;
      const stdin = /\bFROM\s+STDIN\b/i.test(line) || (h.from && /^STDIN\b/i.test(line));
      h.from = /\bFROM\s*$/i.test(line);
      if (stdin || line.includes(';')) {
        copyRows = stdin && (h.sensitive || !h.columns);
        copyHeader = null;
      }
    }
    const listItem = /^\s*-\s+/.test(source) || /^-\s+/.test(raw);
    if (span?.indent != null && !(span.list && listItem) && source.search(/\S/) <= span.indent) span = null;
    if (span) {
      hide(i,'payment-field');
      if (span.closing ? line.toLowerCase().includes(span.closing)
        : span.depth != null && !arrayContinues(span,line)) span = null;
      continue;
    }
    span = fieldSpan(line,source,next,listItem);
    if (span) {
      hide(i,'payment-field');
      if (span.start && !arrayContinues(span,span.start)) span = null;
      next = continuation = false;
      continue;
    }
    // A literal may be wrapped or concatenated across source rows. Keep
    // indices, not a reconstructed PAN. Visit each fragment at most twice.
    // Independent assignments and dates do not form a wrapped card number.
    const value = /[+]\s*$/.test(line) ? line.replace(/^.*?[:=]\s*/, '') : line;
    const literal = value.replace(/[\s'"+;]/g, '');
    if (/^\d{2,19}$/.test(literal)) {
      digits += literal.length;
      fragments.push(i);
      if (digits >= 12) {
        for (const j of fragments) hide(j, 'payment-pan');
        fragments = [];
      }
    } else {
      fragments = [];
      digits = 0;
    }
    if (/["']?(?:card|paymentCard|creditCard)["']?\s*[:=]\s*\{/i.test(line)) card = true;
    if (/^INSERT\s+INTO\b/i.test(line)) insert = true;
    if (insert && line.match(KEY)) sql = true;
    if (/\bVALUES\s*\(/i.test(line)) insert = false;
    const originalRisk = fieldRisk(line) || (raw !== line && fieldRisk(raw));
    let risk = originalRisk;
    if (risk === 'value' && /\bpan\b/i.test(raw)) {
      const fields = spatialFields(raw);
      if (fields !== raw) risk = fieldRisk(logicalLine(fields)) || fieldRisk(fields);
    }
    // In pipe-delimited data the first column can look like a line number.
    if (risk === 'csv') csv = source.includes('|') ? 'pipe' : 'other';
    else if (csv && !quotedCell && !CSV.test(csv === 'pipe' ? raw : source)) csv = false;
    if (csv) for (const ch of source) if (ch === '"') quotedCell = !quotedCell;
    // At column zero '+' can be either a diff prefix or source syntax.
    // With an active field, check both interpretations before releasing a row.
    const continued = continuation && (continuation === 'required' ||
      /^\s*\+\s*["']/.test(raw) || /^\s*\+\s*["']/.test(source));
    const holder = card && /["']?name["']?\s*:\s*["']/i.test(line);
    const kind = TRACK.test(raw) || TRACK.test(line) ? 'payment-track' : PAN.test(raw) || PAN.test(line) ? 'payment-pan' :
      (csv || next || risk || sql || holder || continued) ? 'payment-field' : null;
    continuation = (originalRisk || continued || next) && /["']\s*\+?\s*$/.test(line)
      ? (/\+\s*$/.test(line) ? 'required' : 'possible') : false;
    next = risk === 'next';
    if (line.includes('}')) card = false;
    if (line.includes(';')) insert = sql = false;
    if (kind || (inspectJson && serializedRisk(raw,0))) hide(i,kind || 'payment-field');
  }
  return {text:rows.join(''), redactions:[...counts].map(([kind, count]) => ({kind, count}))};
}
function restricted() {
  const mode = process.env.ARW_PAYMENT_DATA ?? 'auto';
  if (!['auto', 'restricted'].includes(mode)) throw Error('Invalid payment data mode');
  return mode === 'restricted';
}

function paymentRequest(args) {
  const { text } = redactPayment(args.prompt);
  if (args.outputSchema && redactPayment(JSON.stringify(args.outputSchema)).redactions.length) {
    throw Error('Payment data in model schema');
  }
  // A shorter repair can omit the marker while the checkout still contains the original.
  const job = activeJob.getStore();
  if (!restricted() && !job?.isolated && !text.includes(MASK)) return { ...args, prompt:text };
  if (job) job.isolated = true;
  // The Codex adapter isolates this request from ordinary workers' user config.
  const conflicts = [];
  if (args.images?.length) conflicts.push('images');
  if (args.resumeThreadId) conflicts.push('resumeThreadId');
  if (process.env.ARW_EXECUTOR_MODULE) conflicts.push('ARW_EXECUTOR_MODULE');
  if (process.env.ARW_EXECUTOR === 'copilot') conflicts.push('ARW_EXECUTOR=copilot');
  if (conflicts.length) {
    throw Error('Payment data requires a fresh text-only Codex session without custom tools. Remove ' + conflicts.join(', '));
  }
  return { ...args, prompt:text, promptOnly:true, ephemeral:true, mcpServer:null, paymentRestricted:true };
}
// A hunk may omit the header that identifies a sensitive value. Verify both
// sides before exposing text, continuation offsets or evidence aliases.
function allowDiff(file, sources) {
  for (const [side, key, path] of [['reviewed','new_line',file.path],['base','old_line',file.old_path]]) {
    const rows = file.hunks.flatMap(h => h.lines.filter(row => row[key]));
    if (!rows.length) continue;
    if (!path || /[\0\r\n]/.test(path)) return false;
    const original = sources?.code?.(path, side);
    if (!Array.isArray(original)) return false;
    const masked = redactPayment(original.join('\n'));
    if (masked.redactions.length || masked.text.includes(MASK)) return false;
    if (rows.some(row => original[row[key]-1] !== row.text)) return false;
  }
  return true;
}
// Scan each side separately so a removed row cannot join an added row.
// Include unchanged context because it can supply a header for a changed value.
function paymentRanges(hunk) {
  function ranges(key) {
    const rows = hunk.lines.filter(row => row[key]);
    const text = rows.map(row => row.text).join('\n');
    const masked = redactPayment(text);
    if (!text.includes(MASK) && !masked.redactions.length) return [];
    // A bare CR can split a field but never advances a Git line number.
    const lines = masked.text.split('\n');
    const spans = [];
    for (const [i,row] of rows.entries()) {
      if (!lines[i].includes(MASK)) continue;
      const n = row[key], last = spans.at(-1);
      if (last && last[1]+1 === n) last[1] = n;
      else spans.push([n,n]);
    }
    return spans;
  }
  const base = ranges('old_line'), head = ranges('new_line');
  return base.length || head.length ? {base,head} : null;
}

function protectedHunk(hunk) {
  return Boolean(paymentRanges(hunk));
}

module.exports = { redactPayment, paymentRequest, restricted, allowDiff, protectedHunk, paymentRanges, withPaymentJob, withholdReference, sourceOnlyJob };
