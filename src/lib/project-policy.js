'use strict';
// Project policy: what one repository adds to the shared charters and
// checklist. It lives in config/projects/<owner>/<name>/, written by people,
// and is never read from the reviewed checkout: there the PR author controls
// every file.
//   checklist.md  viewpoints "- PRJ-<AREA>-<n>: text", each with an indented
//                 "- source:" (where the rule comes from: path:line, ADR,
//                 incident) and optionally "- paths:" (globs) and "- lines:"
//                 (/regex/flags over changed lines) saying when it applies.
//                 Cited as curated_viewpoint authority like CK-* items.
//   profile.md    context for reviewers: glossary, architecture, hot spots.
//                 Frozen and shown to every worker, never authority.
// A malformed checklist stops the review: a viewpoint silently dropped
// would be a blind spot nobody sees.
const fs = require('node:fs');
const path = require('node:path');
const { ROOT, writeFileAtomic, sha256 } = require('./util');
const git = require('./git');

const ITEM = /^-\s*(PRJ-[A-Z]+-[0-9]+):\s*(\S.*)$/;
const SUB = /^\s+-\s*([a-z]+):\s*(.*)$/;
const NAME = /^[A-Za-z0-9_.-]+$/;

function projectsDir() {
  return process.env.ARW_PROJECTS_DIR ? path.resolve(process.env.ARW_PROJECTS_DIR) : path.join(ROOT, 'config', 'projects');
}

function projectDir(repo) {
  const parts = String(repo || '').split('/');
  if (parts.length !== 2 || parts.some((p) => !NAME.test(p) || /^\.+$/.test(p))) throw new Error(`bad repository name ${JSON.stringify(repo)}: expected owner/name`);
  return path.join(projectsDir(), ...parts.map((p) => p.toLowerCase()));
}

// "**" spans folders, "*" and "?" stay within one.
function globRegex(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      re += glob[i + 2] === '/' ? '(?:.*/)?' : '.*';
      i += glob[i + 2] === '/' ? 2 : 1;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

function parseChecklist(text) {
  const items = [];
  const errors = [];
  let current = null;
  String(text || '').split(/\r?\n/).forEach((line, i) => {
    const at = `line ${i + 1}`;
    const sub = line.match(SUB);
    if (sub) {
      const [, key, value] = sub;
      if (!current) return errors.push(`${at}: "${key}:" outside a viewpoint`);
      if (key === 'source') current.source = value.trim();
      else if (key === 'security') {
        if (Object.hasOwn(current, key) || !['true', 'false'].includes(value.trim())) {
          errors.push(`${current.id}: security must appear once at most and be true or false`);
        } else current.security = value.trim() === 'true';
      }
      else if (key === 'paths') current.paths = value.split(',').map((g) => g.trim()).filter(Boolean);
      else if (key === 'lines') {
        const m = value.trim().match(/^\/(.+)\/([imsu]*)$/);
        if (!m) errors.push(`${current.id}: lines must be written /regex/flags`);
        else {
          try {
            current.lines = new RegExp(m[1], m[2]);
          } catch (err) {
            errors.push(`${current.id}: bad lines regex: ${err.message}`);
          }
        }
      } else errors.push(`${current.id}: unknown key "${key}" (source, paths, lines, security)`);
      return undefined;
    }
    if (!/^-/.test(line)) {
      if (line.trim() && !/^\s*#/.test(line) && current && /^\s/.test(line)) current.text += ` ${line.trim()}`;
      return undefined;
    }
    const m = line.match(ITEM);
    if (!m) {
      current = null;
      return errors.push(`${at}: only PRJ-<AREA>-<n> viewpoints belong here ("- PRJ-PAY-1: text"); shared ones go in config/policies/checklist.md`);
    }
    if (items.some((x) => x.id === m[1])) errors.push(`duplicate id ${m[1]}`);
    current = { id: m[1], text: m[2].trim(), source: '', paths: [], lines: null };
    items.push(current);
    return undefined;
  });
  for (const item of items) {
    if (!item.source) errors.push(`${item.id}: needs a "source:" line (path:line, ADR or incident it comes from)`);
    item.pathRes = item.paths.map(globRegex);
  }
  return { items, errors };
}

// null when the repository has no project folder.
function loadProject(repo) {
  const dir = projectDir(repo);
  // The review owner's register lives beside the project directory so that
  // losing the entire checklist directory cannot remove the requirement.
  const register = dir + '.assurance.json';
  const raw = fs.existsSync(register) ? fs.readFileSync(register, 'utf8') : null;
  if (!fs.existsSync(dir) && raw === null) return null;
  const read = (name) => {
    const file = path.join(dir, name);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  };
  const observable = read('observable-adapters.json');
  const checklist = read('checklist.md');
  const profile = read('profile.md');
  const { items, errors } = parseChecklist(checklist);
  if (errors.length) throw new Error(`project policy for ${repo} (${dir}) is invalid:\n- ${errors.join('\n- ')}\nFix it, then run: arw project check ${repo}`);
  const inputs = [];
  const assurance = raw === null ? null : require('./consequences').checkManifest(JSON.parse(raw), repo, checklist, items);
  if (assurance) inputs.push({id:'project-assurance',kind:'project',content:raw});
  if(observable!=null)inputs.push({id:'project-observable-adapters',kind:'project',content:observable});
  if (checklist != null) inputs.push({ id: 'policy-project-checklist', kind: 'policy', content: checklist });
  if (profile != null) inputs.push({ id: 'project-profile', kind: 'project', content: profile });
  return { repo, dir, inputs, rules: items, ...(assurance?{assurance}:{}), ...(observable!=null?{adapters:require('./behavior/adapters').policy(observable)}:{}) };
}

const CHECKLIST_TEMPLATE = (repo) => `# Project checklist: ${repo}

Viewpoints only this repository needs. Each one says where it comes from
(source) and, optionally, when the runtime asks it: paths (globs, "**" spans
folders) and lines (/regex/flags over the changed lines). With neither, it
is asked for every changed non-test source file.
Add one when an eval or a kept finding shows a defect the shared checklist
misses, and add that case to the eval corpus.

## Example (replace)
- PRJ-GEN-1: Every public endpoint checks the caller's tenant before reading data.
  - source: docs/architecture.md:1
  - paths: src/**
  - lines: /@(Get|Post|Put|Delete|Patch)Mapping/
`;

const PROFILE_TEMPLATE = (repo) => `# ${repo}

Context for reviewers. Never authority: a finding cannot cite this file.
Keep it short; every claim with where it comes from.

## Domain glossary

## Architecture and invariants

## Hot spots
`;

function initProject(repo) {
  const dir = projectDir(repo);
  if (fs.existsSync(dir)) throw new Error(`${dir} already exists`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'checklist.md'), CHECKLIST_TEMPLATE(repo));
  fs.writeFileSync(path.join(dir, 'profile.md'), PROFILE_TEMPLATE(repo));
  return dir;
}

// What a "path:line" citation lacks at `rev` of the checkout, or null when it
// holds: { kind: 'missing' } (no such file) or { kind: 'short', count } (the
// file has fewer lines).
function sourceProblem(checkout, file, line, rev = 'HEAD') {
  const text = git.git(checkout, ['show', `${rev}:${file}`], { allowFail: true });
  if (text == null) return { kind: 'missing' };
  const count = text.replace(/\n$/, '').split('\n').length;
  return line != null && line > count ? { kind: 'short', count } : null;
}

const SOURCE = /^([\w./-]+\.[\w]+)(?::(\d+))?$/;

// Parse errors, plus warnings for path:line sources that HEAD of the
// checkout does not have (a cite may go stale; that is for a person to fix,
// not a reason to stop reviews).
function checkProject(repo, { checkout = null } = {}) {
  const dir = projectDir(repo);
  if (!fs.existsSync(dir)) return { dir, errors: [`no project folder ${dir} (arw project init ${repo})`], warnings: [], items: [] };
  const file = path.join(dir, 'checklist.md');
  const { items, errors } = parseChecklist(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
  if(!errors.length&&fs.existsSync(dir+'.assurance.json')){
    try { loadProject(repo); } catch(err) { errors.push(err.message); }
  }
  const warnings = [];
  if (checkout) {
    for (const item of items) {
      const m = item.source.match(SOURCE);
      if (!m) continue;
      const problem = sourceProblem(checkout, m[1], m[2] ? Number(m[2]) : null);
      if (problem && problem.kind === 'missing') warnings.push(`${item.id}: source ${m[1]} is not in ${checkout} at HEAD`);
      else if (problem) warnings.push(`${item.id}: source ${m[1]} has ${problem.count} lines, not ${m[2]}`);
    }
  }
  return { dir, errors, warnings, items };
}

// Strict form for generated policy: every source must be a path:line (or a
// path) that exists at `rev`, with the line inside the file. { ok, errors }.
function verifySources(checkout, sources, rev = 'HEAD') {
  const errors = [];
  for (const src of sources || []) {
    const m = String(src).match(SOURCE);
    if (!m) {
      errors.push(`${src}: not a path:line citation`);
      continue;
    }
    if (m[2] != null && Number(m[2]) < 1) {
      errors.push(`${src}: line numbers start at 1`);
      continue;
    }
    const problem = sourceProblem(checkout, m[1], m[2] != null ? Number(m[2]) : null, rev);
    if (problem && problem.kind === 'missing') errors.push(`${src}: ${m[1]} is not in ${rev}`);
    else if (problem) errors.push(`${src}: ${m[1]} has ${problem.count} lines, not ${m[2]}`);
  }
  return { ok: errors.length === 0, errors };
}

// Writes checklist.md and profile.md of one repository. The checklist must
// parse (the runtime would refuse to review otherwise); an existing policy is
// replaced only with overwrite. Text is written with LF: frozen hashes are
// byte-exact.
function writeProject(repo, { checklist, profile, overwrite = false } = {}) {
  const dir = projectDir(repo);
  if (typeof checklist !== 'string' || typeof profile !== 'string') throw new Error('writeProject needs the checklist and the profile as text');
  const lf = (t) => t.replace(/\r\n/g, '\n');
  const parsed = parseChecklist(lf(checklist));
  if (parsed.errors.length) throw new Error(`checklist for ${repo} is invalid:\n- ${parsed.errors.join('\n- ')}`);
  const files = ['checklist.md', 'profile.md'].map((n) => path.join(dir, n));
  if (!overwrite && files.some((f) => fs.existsSync(f))) throw new Error(`${dir} already has a project policy; pass overwrite to replace it`);
  writeFileAtomic(files[0], lf(checklist));
  writeFileAtomic(files[1], lf(profile));
  return dir;
}

// Never infer historical classification from the current project's policy.
function frozenRules(runDir, context) {
  const id = 'policy-project-checklist';
  const entry = context.inputs?.find(i => i.id === id);
  if (!entry) return [];
  if (entry.kind !== 'policy' || entry.snapshot !== 'inputs/' + id + '.txt') throw Error('Invalid project policy snapshot');
  const text = require('./freeze').readInput(runDir, context, id);
  if (sha256(text) !== entry.sha256) throw Error('Project policy snapshot changed');
  const { items, errors } = parseChecklist(text);
  if (errors.length) throw Error(errors.join('\n'));
  return items;
}

module.exports = { projectsDir, projectDir, parseChecklist, frozenRules, loadProject, initProject, checkProject, globRegex, verifySources, writeProject,
  attachAssurance:require('./consequences').attach };
