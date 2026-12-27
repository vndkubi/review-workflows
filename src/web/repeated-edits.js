'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const {setImmediate: yieldToServer} = require('node:timers/promises');
const {sha256} = require('../lib/util');
const {loadContext,revisionDir} = require('../lib/freeze');
const {parsePatch} = require('../lib/patch');

// Exact contiguous +/- runs. A group is local to this response. Neither
// source text nor content hashes are sent to the browser in the index.
function blocksOf(file, groups, index) {
  const blocks = [];
  for (const hunk of file.hunks) {
    let block, lines = [];
    function flush() {
      if (block && lines.some(line=>/[\p{L}\p{N}]/u.test(line))) {
        const key = lines.join('\n');
        let group = groups.get(key);
        if (!group) {
          group = {id:groups.size,files:0};
          groups.set(key,group);
        }
        if (group.last !== index) {
          group.last = index;
          group.files++;
        }
        blocks.push({...block,group:group.id});
      }
      block = null;
      lines = [];
    }
    for (const line of hunk.lines) {
      if (line.type === ' ') { flush(); continue; }
      lines.push(line.type+line.text);
      block ||= {};
      const side = line.type === '+' ? 'added' : 'removed';
      const n = line.new_line ?? line.old_line;
      if (!block[side]) block[side] = [n,n];
      else block[side][1] = n;
    }
    flush();
  }
  return blocks;
}

async function readEdits(dir,id) {
  const context = loadContext(dir);
  if (id !== context.context_id || id !== context.context_digest.slice(0,16)) throw Error('Stale plan');
  const {reviewable,patch_sha256} = context.source;
  const indices = new Map(reviewable.map((file,i)=>[file,i]));
  if (indices.size !== reviewable.length) throw Error('Ambiguous plan');
  const raw = await fs.readFile(path.join(revisionDir(dir,id),'review.patch'));
  if (sha256(raw) !== patch_sha256) throw Error('Patch changed');
  const rows = reviewable.map(()=>null), groups = new Map(), seen = new Set();
  let count = 0;
  for (const part of raw.toString('utf8').split(/(?=^diff --git )/m)) {
    if (++count % 32 === 0) await yieldToServer();
    // parsePatch strips a trailing CR. Keep it significant in changed lines.
    if (part.includes('\uFFFD') || part.includes('\n\\ No newline at end of file')) continue;
    const [file] = parsePatch(part.replace(/\r\n/g,'\r\r\n'));
    if (!file?.path || file.binary || !file.hunks.length) continue;
    const i = indices.get(file.path);
    if (i == null) continue;
    if (seen.has(i)) throw Error('Ambiguous patch');
    seen.add(i);
    rows[i] = {base:file.old_path,blocks:blocksOf(file,groups,i)};
  }
  const counts = Array.from(groups.values(),group=>group.files);
  for (const row of rows) if (row) for (const block of row.blocks) block.files = counts[block.group];
  if (loadContext(dir).context_digest !== context.context_digest) throw Error('Plan changed');
  return rows;
}

module.exports = {readEdits};
