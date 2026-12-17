'use strict';
// Advisory input for a fresh reviewer call. Only a completed turn provides
// authoritative usage. Never consult the interactive user's sessions.
const fs = require('node:fs');
const path = require('node:path');

const MAX_BYTES = 128 * 1024;
function inputReader(home, thread, started) {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(thread)) return () => null;
  const date = new Date(started);
  const local = new Date(started - date.getTimezoneOffset()*60000);
  const days = new Set([date,local].map(d => d.toISOString().slice(0,10)));
  let file;
  function locate() {
    const found = [];
    for (const day of days) {
      const dir = path.join(home,'sessions',...day.split('-'));
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir,{withFileTypes:true})) {
        if (entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith('-'+thread+'.jsonl'))
          found.push(path.join(dir,entry.name));
      }
    }
    if (found.length !== 1 || !fs.realpathSync(found[0]).startsWith(fs.realpathSync(home)+path.sep)) return null;
    return found[0];
  }
  return function sample() {
    let fd;
    try {
      file ||= locate();
      if (!file || !fs.lstatSync(file).isFile()) return null;
      fd = fs.openSync(file,'r');
      const size = fs.fstatSync(fd).size, start = Math.max(0,size-MAX_BYTES);
      const buf = Buffer.alloc(size-start);
      const read = fs.readSync(fd,buf,0,buf.length,start);
      const rows = buf.toString('utf8',0,read).split('\n');
      // Ignore a partial write and any partial first line from a tail read.
      for (let i=rows.length-2; i >= (start ? 1 : 0); i--) {
        if (!rows[i].includes('"token_count"')) continue;
        let ev;
        try { ev = JSON.parse(rows[i]); } catch { continue; }
        const at = Date.parse(ev?.timestamp);
        if (ev?.type !== 'event_msg' || ev.payload?.type !== 'token_count' ||
            !Number.isFinite(at) || at < started || at > Date.now()) continue;
        const n = ev.payload.info?.total_token_usage?.input_tokens;
        if (Number.isSafeInteger(n) && n >= 0) return n;
      }
    } catch { /* optional worker telemetry can disappear on cleanup */ }
    finally { if (fd != null) fs.closeSync(fd); }
    return null;
  };
}

module.exports = {inputReader};
