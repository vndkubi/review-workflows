#!/usr/bin/env node
'use strict';
// Blind human adjudication CLI for `scripts/review-quality.js` exports.
// Never reads `key.json`, never reveals model/run/stage/arm, never auto-labels TP/FP,
// and writes `labels.json` directly importable by `scripts/quality/adjudication.js`.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const readline = require('node:readline');
const { parseArgs } = require('node:util');

const BATCHES = ['random', 'priority', 'hidden', 'controls', 'all'];
const ROOT_RE = /^[-A-Za-z0-9_.]{1,100}$/;
const LOCK_NAME = 'adjudication.lock';
const RECLAIM_LOCK_NAME = 'adjudication.reclaim.lock';

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function fileDigestOrNull(file) {
  if (!fs.existsSync(file)) return null;
  return sha256(fs.readFileSync(file));
}

function writeJsonAtomic(file, obj) {
  const payload = JSON.stringify(obj, null, 2) + '\n';
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, payload, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return sha256(Buffer.from(payload, 'utf8'));
}

// Fail-closed: only ESRCH proves the owner PID is dead.
function isPidDeadStrict(pid, killFn = process.kill) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    killFn(pid, 0);
    return false;
  } catch (err) {
    return Boolean(err && err.code === 'ESRCH');
  }
}

function parseLockMetadata(raw) {
  if (!raw || !String(raw).trim()) return null;
  try {
    const obj = JSON.parse(String(raw));
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    if (!Number.isInteger(obj.pid) || obj.pid <= 0) return null;
    if (typeof obj.host !== 'string' || !obj.host) return null;
    return obj;
  } catch {
    return null;
  }
}

function tryCreateLockFile(tmpPath, lockPath, payload, fsOps) {
  // Publish lock metadata atomically so readers never observe an empty lock file.
  fsOps.writeFileSync(tmpPath, payload, { mode: 0o600 });
  try {
    fsOps.linkSync(tmpPath, lockPath);
    return true;
  } catch (err) {
    if (err && err.code === 'EEXIST') return false;
    throw err;
  } finally {
    try { fsOps.unlinkSync(tmpPath); } catch { /* ignore cleanup */ }
  }
}

function acquireWriterLock(folder, { fsOps = fs, killFn = process.kill, host = os.hostname() } = {}) {
  const root = path.resolve(folder);
  const lockPath = path.join(root, LOCK_NAME);
  const reclaimPath = path.join(root, RECLAIM_LOCK_NAME);
  const token = crypto.randomBytes(8).toString('hex');
  const tmpPath = path.join(root, `.${LOCK_NAME}.${process.pid}.${token}.tmp`);
  const payload = JSON.stringify({
    pid: process.pid,
    host,
    token,
    started_at: new Date().toISOString(),
  }) + '\n';

  const makeHandle = () => ({
    lockPath,
    token,
    release() {
      try {
        const cur = parseLockMetadata(fsOps.readFileSync(lockPath, 'utf8'));
        if (cur && cur.token === token) fsOps.unlinkSync(lockPath);
      } catch { /* already gone or replaced */ }
    },
  });

  if (tryCreateLockFile(tmpPath, lockPath, payload, fsOps)) {
    return makeHandle();
  }

  // Reclaim stale lock strictly inside an exclusive reclaim mutex (fail-closed on any ambiguity).
  let reclaimFd = null;
  try {
    reclaimFd = fsOps.openSync(reclaimPath, 'wx', 0o600);
    fsOps.writeFileSync(reclaimFd, payload, 'utf8');
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      const lockErr = new Error(`adjudication writer lock is currently held or being reclaimed (${lockPath}; reclaim mutex: ${reclaimPath})`);
      lockErr.code = 'ELOCKED';
      throw lockErr;
    }
    throw err;
  } finally {
    if (reclaimFd != null) {
      try { fsOps.closeSync(reclaimFd); } catch { /* ignore */ }
    }
  }

  try {
    let existingRaw = null;
    try {
      existingRaw = fsOps.readFileSync(lockPath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        // Previous owner released between initial attempt and reclaim mutex acquisition.
        if (tryCreateLockFile(tmpPath, lockPath, payload, fsOps)) return makeHandle();
        const lockErr = new Error(`adjudication writer lock is held by another writer (${lockPath})`);
        lockErr.code = 'ELOCKED';
        throw lockErr;
      }
      throw err;
    }

    const existing = parseLockMetadata(existingRaw);
    const verifiedStale = Boolean(existing && existing.host === host && isPidDeadStrict(existing.pid, killFn));
    if (!verifiedStale) {
      const owner = existing?.pid ? `pid ${existing.pid}@${existing.host}` : 'an active or initializing writer';
      const lockErr = new Error(`adjudication writer lock is held by ${owner} (${lockPath})`);
      lockErr.code = 'ELOCKED';
      throw lockErr;
    }

    // Verified stale while holding reclaim mutex: unlink once and immediately link our lock.
    // If a fresh writer wins the single link race, we fail closed without ever unlinking its lock.
    try { fsOps.unlinkSync(lockPath); } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
    if (tryCreateLockFile(tmpPath, lockPath, payload, fsOps)) {
      return makeHandle();
    }
    const lockErr = new Error(`adjudication writer lock was acquired by another writer during reclaim (${lockPath})`);
    lockErr.code = 'ELOCKED';
    throw lockErr;
  } finally {
    try { fsOps.unlinkSync(reclaimPath); } catch { /* ignore */ }
  }
}

function selectBatch(items, batchesObj, { batch = 'random', corpus = null } = {}) {
  if (!BATCHES.includes(batch)) throw new Error(`invalid --batch "${batch}" (expected one of ${BATCHES.join(', ')})`);
  const byId = new Map();
  const deduped = [];
  for (const item of items) {
    if (!item || typeof item.blind_id !== 'string' || byId.has(item.blind_id)) continue;
    byId.set(item.blind_id, item);
    deduped.push(item);
  }
  if (batch === 'all') {
    if (corpus) throw new Error('cannot combine --batch all with --corpus: batches.json caps sampled subsets and blind.json intentionally omits corpus');
    return deduped;
  }
  if (!batchesObj || typeof batchesObj !== 'object') {
    throw new Error(`batches.json is required for --batch ${batch}; use --batch all when batches.json is absent`);
  }
  const corpora = corpus ? [corpus] : Object.keys(batchesObj).sort();
  if (corpus && !Object.hasOwn(batchesObj, corpus)) {
    throw new Error(`unknown --corpus "${corpus}" in batches.json (available: ${Object.keys(batchesObj).join(', ')})`);
  }
  const seen = new Set();
  const out = [];
  for (const c of corpora) {
    const ids = Array.isArray(batchesObj[c]?.[batch]) ? batchesObj[c][batch] : [];
    for (const id of ids) {
      if (seen.has(id) || !byId.has(id)) continue;
      seen.add(id);
      out.push(byId.get(id));
    }
  }
  return out;
}

function reconcileProgress(labels, progress) {
  const statuses = { ...(progress.statuses || {}) };
  for (const [id, entry] of Object.entries(labels)) {
    const isDecided = Boolean(entry && typeof entry === 'object' && (entry.decision === 'tp' || entry.decision === 'fp'));
    if (isDecided) {
      statuses[id] = { status: entry.decision, at: statuses[id]?.at || new Date().toISOString() };
    } else if (statuses[id]?.status === 'tp' || statuses[id]?.status === 'fp') {
      // Crash recovery: labels.json is authoritative; clear stale tp/fp progress when labels[id] === ''.
      delete statuses[id];
    }
  }
  return { ...progress, statuses };
}

function loadSession(dir, { batch = 'random', corpus = null } = {}) {
  const folder = path.resolve(dir);
  const blindPath = path.join(folder, fs.existsSync(path.join(folder, 'blind.json')) ? 'blind.json' : 'items.json');
  const labelsPath = path.join(folder, 'labels.json');
  const batchesPath = path.join(folder, 'batches.json');
  const progressPath = path.join(folder, 'adjudication-progress.json');

  const blindRaw = fs.readFileSync(blindPath);
  const blindDigest = sha256(blindRaw);
  const items = JSON.parse(blindRaw.toString('utf8'));
  if (!Array.isArray(items)) throw new Error('blind.json must be an array');

  const batchesObj = fs.existsSync(batchesPath) ? JSON.parse(fs.readFileSync(batchesPath, 'utf8')) : null;
  const queue = selectBatch(items, batchesObj, { batch, corpus });

  const labelsRaw = fs.existsSync(labelsPath) ? fs.readFileSync(labelsPath) : null;
  const labelsDigest = labelsRaw ? sha256(labelsRaw) : null;
  const labels = labelsRaw ? JSON.parse(labelsRaw.toString('utf8')) : {};
  if (!labels || typeof labels !== 'object' || Array.isArray(labels)) throw new Error('labels.json must be an object');
  for (const item of items) {
    if (!Object.hasOwn(labels, item.blind_id)) labels[item.blind_id] = '';
  }

  const progressRaw = fs.existsSync(progressPath) ? fs.readFileSync(progressPath) : null;
  const progressDigest = progressRaw ? sha256(progressRaw) : null;
  let progress = { schema_version: 1, blind_sha256: blindDigest, statuses: {} };
  if (progressRaw) {
    const loaded = JSON.parse(progressRaw.toString('utf8'));
    if (!loaded || typeof loaded.blind_sha256 !== 'string' || loaded.blind_sha256 !== blindDigest) {
      throw new Error(`stale blind.json digest: progress recorded ${String(loaded?.blind_sha256 || 'missing').slice(0, 12)}, current is ${blindDigest.slice(0, 12)}`);
    }
    progress = { schema_version: 1, blind_sha256: blindDigest, statuses: loaded.statuses || {} };
  }

  progress = reconcileProgress(labels, progress);

  return {
    folder, blindPath, labelsPath, progressPath,
    blindDigest, labelsDigest, progressDigest,
    dirty: false,
    _lock: null,
    items, queue, labels, progress, batch, corpus,
  };
}

function applyChoice(session, blindId, choice) {
  if (!Object.hasOwn(session.labels, blindId)) throw new Error(`unknown blind_id "${blindId}"`);
  const action = choice?.action;
  const now = new Date().toISOString();
  if (action === 'tp' || action === 'fp') {
    const reason = String(choice.reason || '').trim();
    if (!reason) throw new Error('a non-empty reason is required for tp/fp');
    const entry = { decision: action, reason };
    if (choice.root != null && String(choice.root).trim()) {
      if (action !== 'tp') throw new Error('root is only valid for tp decisions');
      const root = String(choice.root).trim();
      if (!ROOT_RE.test(root)) throw new Error(`invalid root "${root}"`);
      if (!Array.isArray(choice.labels)) throw new Error('labels array is required when root is specified');
      entry.root = root;
      entry.labels = choice.labels.map((s) => String(s).trim()).filter(Boolean);
    } else if (choice.labels != null) {
      throw new Error('labels require a confirmed root');
    }
    session.labels[blindId] = entry;
    session.progress.statuses[blindId] = { status: action, at: now };
    session.dirty = true;
    return entry;
  }
  if (action === 'uncertain' || action === 'skip') {
    const existing = session.labels[blindId];
    if (action === 'skip' && existing && typeof existing === 'object' && (existing.decision === 'tp' || existing.decision === 'fp')) {
      return existing;
    }
    // Keep empty string in labels.json so scripts/quality/adjudication.js ignores undecided items.
    session.labels[blindId] = '';
    session.progress.statuses[blindId] = {
      status: action,
      ...(choice.note ? { note: String(choice.note).trim() } : {}),
      at: now,
    };
    session.dirty = true;
    return '';
  }
  throw new Error(`unsupported action "${action}"`);
}

function saveSession(session, { force = false } = {}) {
  if (!session.dirty && !force) return false;
  const tempLock = session._lock ? null : acquireWriterLock(session.folder);
  try {
    const currentBlindDigest = sha256(fs.readFileSync(session.blindPath));
    if (currentBlindDigest !== session.blindDigest) {
      const err = new Error(`stale blind.json digest on save: expected ${session.blindDigest.slice(0, 12)}, got ${currentBlindDigest.slice(0, 12)}`);
      err.code = 'ESTALE_BLIND';
      throw err;
    }
    const currentLabelsDigest = fileDigestOrNull(session.labelsPath);
    if (currentLabelsDigest !== session.labelsDigest) {
      const err = new Error('concurrent modification detected: labels.json changed on disk since this session loaded');
      err.code = 'ECONFLICT';
      throw err;
    }
    const currentProgressDigest = fileDigestOrNull(session.progressPath);
    if (currentProgressDigest !== session.progressDigest) {
      const err = new Error('concurrent modification detected: adjudication-progress.json changed on disk since this session loaded');
      err.code = 'ECONFLICT';
      throw err;
    }
    // Write labels.json first as primary source, then sidecar progress.
    session.labelsDigest = writeJsonAtomic(session.labelsPath, session.labels);
    session.progressDigest = writeJsonAtomic(session.progressPath, session.progress);
    session.dirty = false;
    return true;
  } finally {
    if (tempLock) tempLock.release();
  }
}

function formatFinding(item, idx, total, session) {
  const cur = session.labels[item.blind_id];
  const st = session.progress.statuses[item.blind_id];
  const stateLabel = cur && typeof cur === 'object'
    ? `${cur.decision.toUpperCase()} (${cur.reason})`
    : (st && (st.status === 'uncertain' || st.status === 'skip'))
      ? st.status.toUpperCase()
      : 'UNDECIDED';
  const lines = [
    '',
    `================================================================`,
    `Finding ${idx + 1} / ${total}  [${item.blind_id}]  Status: ${stateLabel}`,
    `Severity: ${item.severity || '-'}  |  Title: ${item.title || '-'}`,
    `As-is:    ${item.asis || '-'}`,
    `To-be:    ${item.tobe || '-'}`,
    `Impact:   ${item.impact || '-'}`,
    `Evidence:`,
  ];
  for (const ev of item.evidence || []) {
    lines.push(`  - ${ev.path}:${ev.start_line}-${ev.end_line} (${String(ev.commit || '').slice(0, 10)})`);
    for (const ql of String(ev.quote || '').split(/\r?\n/)) lines.push(`      ${ql}`);
  }
  lines.push('Actions: [t] TP  [f] FP  [u] Uncertain  [s] Skip  [b] Back  [q] Save & exit');
  return lines.join('\n');
}

function statusSummary(session) {
  let tp = 0, fp = 0, uncertain = 0, skip = 0, pending = 0;
  for (const item of session.queue) {
    const cur = session.labels[item.blind_id];
    const st = session.progress.statuses[item.blind_id]?.status;
    if (cur && typeof cur === 'object' && cur.decision === 'tp') tp++;
    else if (cur && typeof cur === 'object' && cur.decision === 'fp') fp++;
    else if (st === 'uncertain') uncertain++;
    else if (st === 'skip') skip++;
    else pending++;
  }
  return { batch: session.batch, corpus: session.corpus, total: session.queue.length, tp, fp, uncertain, skip, pending };
}

function isDecidedOrTriaged(session, blindId) {
  const cur = session.labels[blindId];
  if (cur && typeof cur === 'object' && (cur.decision === 'tp' || cur.decision === 'fp')) return true;
  const st = session.progress.statuses[blindId]?.status;
  return st === 'uncertain' || st === 'skip';
}

async function runInteractive(session, { input = process.stdin, output = process.stdout } = {}) {
  const writeLine = (s) => output.write(String(s) + '\n');
  if (!session.queue.length) {
    writeLine('No findings in selected batch.');
    return;
  }
  const lock = acquireWriterLock(session.folder);
  session._lock = lock;
  const rl = readline.createInterface({ input, output, terminal: Boolean(input.isTTY) });
  const lineQueue = [];
  const waiters = [];
  let closed = false;
  rl.on('line', (line) => {
    if (waiters.length) waiters.shift()(line);
    else lineQueue.push(line);
  });
  rl.on('close', () => {
    closed = true;
    while (waiters.length) waiters.shift()(null);
  });
  const ask = (q) => {
    output.write(q);
    if (lineQueue.length) return Promise.resolve(lineQueue.shift());
    if (closed) return Promise.resolve(null);
    return new Promise((resolve) => waiters.push(resolve));
  };

  const persistChoice = (blindId, choice) => {
    const prevLabel = structuredClone(session.labels[blindId]);
    const prevStatus = Object.hasOwn(session.progress.statuses, blindId)
      ? structuredClone(session.progress.statuses[blindId])
      : undefined;
    const prevDirty = session.dirty;
    try {
      applyChoice(session, blindId, choice);
    } catch (err) {
      session.labels[blindId] = prevLabel;
      if (prevStatus === undefined) delete session.progress.statuses[blindId];
      else session.progress.statuses[blindId] = prevStatus;
      session.dirty = prevDirty;
      writeLine(`Invalid input: ${err.message}`);
      return false;
    }
    try {
      saveSession(session);
      return true;
    } catch (err) {
      session.labels[blindId] = prevLabel;
      if (prevStatus === undefined) delete session.progress.statuses[blindId];
      else session.progress.statuses[blindId] = prevStatus;
      session.dirty = prevDirty;
      throw err;
    }
  };

  let idx = session.queue.findIndex((x) => !isDecidedOrTriaged(session, x.blind_id));
  if (idx < 0) idx = 0;

  try {
    while (idx >= 0 && idx < session.queue.length) {
      const item = session.queue[idx];
      writeLine(formatFinding(item, idx, session.queue.length, session));
      const rawAns = await ask('> ');
      if (rawAns == null) {
        if (session.dirty) saveSession(session);
        writeLine(`Exited on EOF. ${JSON.stringify(statusSummary(session))}`);
        return;
      }
      const ans = rawAns.trim().toLowerCase();
      if (ans === 'q') {
        if (session.dirty) saveSession(session);
        writeLine(`Saved. ${JSON.stringify(statusSummary(session))}`);
        return;
      }
      if (ans === 'b') {
        // Navigation only: never erase an already-recorded decision.
        idx = Math.max(0, idx - 1);
        continue;
      }
      if (ans === 't' || ans === 'f') {
        const rawReason = await ask('Reason (required): ');
        if (rawReason == null) {
          if (session.dirty) saveSession(session);
          writeLine(`Exited on EOF (partial entry discarded). ${JSON.stringify(statusSummary(session))}`);
          return;
        }
        const reason = rawReason.trim();
        if (!reason) {
          writeLine('Reason is required. Nothing changed.');
          continue;
        }
        let root = null;
        let labels = null;
        if (ans === 't') {
          const rawRoot = await ask('Optional root ID (blank to skip): ');
          if (rawRoot == null) {
            if (session.dirty) saveSession(session);
            writeLine(`Exited on EOF (partial entry discarded). ${JSON.stringify(statusSummary(session))}`);
            return;
          }
          const r = rawRoot.trim();
          if (r) {
            root = r;
            const rawLabels = await ask('Matched expected label IDs (comma-separated, may be empty): ');
            if (rawLabels == null) {
              if (session.dirty) saveSession(session);
              writeLine(`Exited on EOF (partial entry discarded). ${JSON.stringify(statusSummary(session))}`);
              return;
            }
            const ls = rawLabels.trim();
            labels = ls ? ls.split(',').map((s) => s.trim()).filter(Boolean) : [];
          }
        }
        if (persistChoice(item.blind_id, { action: ans === 't' ? 'tp' : 'fp', reason, ...(root ? { root, labels } : {}) })) {
          idx += 1;
        }
        continue;
      }
      if (ans === 'u' || ans === 's') {
        const rawNote = await ask('Optional note (blank to skip): ');
        if (rawNote == null) {
          if (session.dirty) saveSession(session);
          writeLine(`Exited on EOF (partial entry discarded). ${JSON.stringify(statusSummary(session))}`);
          return;
        }
        const note = rawNote.trim();
        if (persistChoice(item.blind_id, { action: ans === 'u' ? 'uncertain' : 'skip', note })) {
          idx += 1;
        }
        continue;
      }
      writeLine('Unknown command. Use t, f, u, s, b, or q.');
    }
    if (session.dirty) saveSession(session);
    writeLine(`Batch complete. ${JSON.stringify(statusSummary(session))}`);
  } finally {
    rl.close();
    session._lock = null;
    lock.release();
  }
}

const phases = {
  finding: { file: 'labels.json', field: 'finding_verdict', choices: { t: 'TP', f: 'FP', u: 'UNKNOWN' } },
  link: { file: 'link-decisions.json', field: 'label_link_verdict',
    choices: { c: 'CONFIRMED_LINK', w: 'WRONG_LABEL', i: 'INSUFFICIENT_ORACLE', u: 'UNKNOWN' } },
};

// Both the reviewer and the importer use the same public identities and enums.
function loadAudit(folder) {
  const file = path.join(folder, 'items.json');
  const bytes = fs.readFileSync(file);
  const items = JSON.parse(bytes);
  const digest = sha256(bytes);
  function phase(name) {
    const spec = phases[name];
    const target = path.join(folder, spec.file);
    const queue = items.flatMap(item => name === 'finding' ? [{ item }] :
      item.candidates.map(candidate => ({ item, candidate })));
    const ids = new Map(queue.map(({ item, candidate }) => [candidate?.candidate_id ?? item.blind_id, item.blind_id]));
    if (ids.size !== queue.length) throw Error('Duplicate blind identity');
    const raw = fs.existsSync(target) ? fs.readFileSync(target) : null;
    const data = raw ? JSON.parse(raw) : { schema_version: 1, items_sha256: digest, rows: [] };
    if (data.schema_version !== 1 || data.items_sha256 !== digest || !Array.isArray(data.rows))
      throw Error('Stale or invalid ' + spec.file);
    const decisions = new Map();
    for (const row of data.rows) {
      const id = name === 'finding' ? row.blind_id : row.candidate_id;
      if (!ids.has(id) || ids.get(id) !== row.blind_id || decisions.has(id) ||
          !Object.values(spec.choices).includes(row[spec.field]) || typeof row.reason !== 'string')
        throw Error('Invalid or duplicate decision in ' + spec.file);
      decisions.set(id, row);
    }
    return { ...spec, queue, decisions, data, target, previous: raw && sha256(raw) };
  }
  const finding = phase('finding'), link = phase('link');
  for (const row of link.decisions.values()) {
    if (row.label_link_verdict === 'CONFIRMED_LINK' && finding.decisions.get(row.blind_id)?.finding_verdict === 'FP')
      throw Error('Contradiction: FP + CONFIRMED_LINK');
  }
  return { finding, link, digest, file };
}

async function reviewAudit(folder, name, status) {
  if (!Object.hasOwn(phases, name)) throw Error('Expected --phase finding or link');
  const lock = status ? null : acquireWriterLock(folder);
  let rl;
  try {
    const audit = loadAudit(folder);
    const progress = p => ({ total: p.queue.length, decided: p.decisions.size, pending: p.queue.length - p.decisions.size });
    if (status) return console.log(JSON.stringify({ finding: progress(audit.finding), link: progress(audit.link) }));
    const p = audit[name];
    rl = readline.createInterface({ input: process.stdin, terminal: !!process.stdin.isTTY, output: process.stdout });
    const lines = rl[Symbol.asyncIterator]();
    for (const { item, candidate } of p.queue) {
      const { blind_id, severity, title, asis, tobe, impact, evidence } = item;
      if (p.decisions.has(candidate?.candidate_id ?? blind_id)) continue;
      console.log(JSON.stringify({ blind_id, severity, title, asis, tobe, impact, evidence, candidate }, null, 2));
      console.log(Object.entries(p.choices).map(([k, v]) => '[' + k + '] ' + v).join('  ') + '  [s] Skip  [q] Quit (optional reason on same line)');
      for (;;) {
        const { done, value } = await lines.next();
        if (done) return;
        const [key, ...words] = value.trim().split(/\s+/);
        if (key === 'q') return;
        if (key === 's') break;
        if (!Object.hasOwn(p.choices, key)) { console.log('Invalid choice'); continue; }
        if ((key === 'c' && audit.finding.decisions.get(blind_id)?.finding_verdict === 'FP') ||
            (key === 'f' && item.candidates.some(c => audit.link.decisions.get(c.candidate_id)?.label_link_verdict === 'CONFIRMED_LINK'))) {
          console.log('Contradiction: FP + CONFIRMED_LINK');
          continue;
        }
        if (fileDigestOrNull(audit.file) !== audit.digest || fileDigestOrNull(p.target) !== p.previous)
          throw Error('Stale audit session');
        p.data.rows.push({ blind_id, ...(candidate && { candidate_id: candidate.candidate_id }),
          [p.field]: p.choices[key], reason: words.join(' ') });
        p.previous = writeJsonAtomic(p.target, p.data);
        break;
      }
    }
  } finally {
    rl?.close();
    lock?.release();
  }
}

async function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      input: { type: 'string' },
      phase: { type: 'string' },
      batch: { type: 'string', default: 'random' },
      corpus: { type: 'string' },
      status: { type: 'boolean', default: false },
    },
  });
  if (!values.input) {
    console.error('Usage: node scripts/adjudicate.js --input <blind-folder> [--batch random|priority|hidden|controls|all] [--corpus <name>] [--status]');
    process.exit(2);
  }
  const folder = fs.existsSync(path.join(values.input, 'blind/items.json')) ? path.join(values.input, 'blind') : values.input;
  const items = path.join(folder, 'items.json');
  if (values.phase !== undefined || (fs.existsSync(items) && !fs.existsSync(path.join(folder, 'blind.json')) &&
      JSON.parse(fs.readFileSync(items, 'utf8')).every(i => Array.isArray(i.candidates))))
    return reviewAudit(folder, values.phase ?? 'finding', values.status);
  const session = loadSession(values.input, { batch: values.batch, corpus: values.corpus || null });
  if (values.status) {
    console.log(JSON.stringify(statusSummary(session), null, 2));
    return;
  }
  await runInteractive(session);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

module.exports = {
  loadAudit, writeJsonAtomic,
  loadSession,
  selectBatch,
  applyChoice,
  saveSession,
  statusSummary,
  formatFinding,
  reconcileProgress,
  acquireWriterLock,
  runInteractive,
  BATCHES,
};
