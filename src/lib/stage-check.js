'use strict';
// Offline CI check. A match describes submitted data and never records a gate.
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { sha256 } = require('./util');
const { uniqueKeys } = require('./json-recovery');
const { projectDir } = require('./project-policy');

const usage = 'arw check-stage <stage> --repo owner/name --artifact file.json [--expected plan.json] [--revision sha] [--json]';
const object = v => !!v && typeof v === 'object' && !Array.isArray(v);
const text = v => typeof v === 'string' && !!v.trim();
const checks = {
  text,
  empty: v => Array.isArray(v) && v.length === 0,
  nonempty: v => Array.isArray(v) && v.length > 0,
  revision: (v, rule, revision) => v === revision,
  equals: (v, rule) => v === rule.value,
};

function read(file, label, limit) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > limit) throw Error();
    const bytes = fs.readFileSync(file);
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const value = JSON.parse(raw);
    if (!object(value) || !uniqueKeys(raw.trim())) throw Error();
    return { value, digest: sha256(bytes) };
  } catch {
    throw Error('Check ' + label + ' file, size and UTF-8 JSON object with unique keys (limit ' + limit + ' bytes).');
  }
}

const validPath = v => text(v) && v.length <= 200 && /^[A-Za-z_][\w-]*(?:\[\])?(?:\.[A-Za-z_][\w-]*(?:\[\])?)*$/.test(v);

function validFields(fields) {
  return Array.isArray(fields) && fields.length >= 2 && fields.length <= 8 &&
    new Set(fields).size === fields.length && fields.every(f => text(f) && /^[A-Za-z_][\w-]{0,63}$/.test(f));
}

function validate(policy) {
  const rules = policy.rules;
  if (policy.version !== 1 || Object.keys(policy).length !== 2 ||
      !Array.isArray(rules) || !rules.length || rules.length > 100) throw Error('Expected version 1 and 1–100 rules.');
  const ids = new Set();
  for (const [i, r] of rules.entries()) {
    const eq = r?.check === 'equals', trace = r?.check === 'covers';
    const linked = trace && Object.hasOwn(r, 'fields');
    if ((linked && !validFields(r.fields)) || !object(r) || !text(r.id) || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(r.id) || ids.has(r.id) ||
        !text(r.message) || r.message.length > 300 || /[\x00-\x1f\x7f]/.test(r.message) ||
        !validPath(r.path) || (trace && (!r.path.includes('[]') || !validPath(r.expected) || !r.expected.includes('[]'))) ||
        !text(r.check) || (!trace && !Object.hasOwn(checks, r.check)) || Object.keys(r).length !== (linked ? 6 : eq || trace ? 5 : 4) ||
        (eq && !(text(r.value) || typeof r.value === 'boolean'))) {
      throw Error('Invalid or duplicate rule at rules[' + i + ']. Check id, path, check, message and the required value or expected path and optional fields.');
    }
    ids.add(r.id);
  }
  return rules;
}

const validId = v => text(v) && /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/.test(v);

function linkKey(row, fields, at, invalid) {
  const ids = [];
  for (const field of fields) {
    if (!object(row) || !Object.hasOwn(row, field) || !validId(row[field])) return invalid(at + '.' + field);
    ids.push(row[field]);
  }
  return JSON.stringify(ids);
}

function evaluate(rules, input, expected, revision) {
  const issues = [], coverage = [];
  let failed = 0, visits = 0;
  function walk(root, selector, accept, fail) {
    const parts = selector.split('.');
    function visit(node, at, index) {
      if (++visits > 1000000) throw Error('Stage check too large. Split the artifact or policy.');
      if (index === parts.length) {
        accept(node, at);
        return;
      }
      const part = parts[index], each = part.endsWith('[]');
      const key = each ? part.slice(0, -2) : part;
      const next = at ? at + '.' + key : key;
      if (!object(node) || !Object.hasOwn(node, key)) return fail(next);
      const value = node[key];
      if (!each) return visit(value, next, index + 1);
      if (!Array.isArray(value) || !value.length) return fail(next);
      value.forEach((item, i) => visit(item, next + '[' + i + ']', index + 1));
    }
    visit(root, '', 0);
  }
  for (const rule of rules) {
    function fail(at, message = rule.message) {
      failed++;
      if (issues.length < 100) issues.push({ id: rule.id, path: at, message });
    }
    if (rule.check !== 'covers') {
      walk(input, rule.path, (value, at) => { if (!checks[rule.check](value, rule, revision)) fail(at); }, fail);
      continue;
    }

    // Derive the denominator exclusively from the independent plan.
    const pending = new Map(), fields = rule.fields;
    function invalid(at) {
      throw Error('Expected a nonempty list of unique ' + (fields ? 'links' : 'IDs') + ' for ' + rule.id + ' at expected.' + at);
    }
    walk(expected.value, rule.expected, (row, at) => {
      const id = fields ? linkKey(row, fields, at, invalid) : row;
      if (pending.has(id) || (!fields && !validId(id))) invalid(at);
      pending.set(id, at);
    }, invalid);
    if (input.expected_sha256 !== expected.digest) {
      fail('expected_sha256', 'Supply results bound to this exact plan.');
      continue;
    }
    const required = pending.size;
    const seen = new Set();
    walk(input, rule.path, (row, at) => {
      const id = fields ? linkKey(row, fields, at, fail) : row;
      if (fields && id === undefined) return;
      if (seen.has(id)) return; // several tests may cover one scenario
      if (!pending.delete(id)) return fail(at, fields ? 'Use a link from the expected plan.' : 'Use a scenario ID from the expected plan.');
      seen.add(id);
    }, fail);
    coverage.push({ id: rule.id, matched: seen.size, required, ...(fields ? { fields } : {}) });
    for (const [id, at] of pending) {
      if (issues.length >= 100) { failed++; continue; }
      const label = fields ? JSON.parse(id).map((value, i) => fields[i] + '=' + value).join(', ') : id;
      fail('expected.' + at, 'Missing ' + label + '. ' + rule.message);
    }
  }
  return { status: failed ? 'UNMET' : 'MET', rules: rules.length, failed, issues,
    ...(expected ? { expected_sha256: expected.digest, coverage } : {}) };
}

function run(args) {
  if (args.length === 1 && args[0] === '--help') { console.log(usage); return 0; }
  try {
    const options = { repo: { type: 'string' }, artifact: { type: 'string' }, expected: { type: 'string' }, revision: { type: 'string' }, json: { type: 'boolean' } };
    const { values, positionals, tokens } = parseArgs({ args, options, allowPositionals: true, tokens: true });
    const [stage] = positionals;
    if (positionals.length !== 1 || !/^[a-z][a-z0-9-]{0,47}$/.test(stage) || !values.repo || !values.artifact ||
        tokens.length !== Object.keys(values).length + 1) throw Error(usage);
    const file = path.join(projectDir(values.repo), 'stages', stage + '.json');
    const policy = read(file, 'policy for ' + values.repo + '/stages/' + stage + '.json', 128 * 1024);
    const rules = validate(policy.value);
    const needsRevision = rules.some(r => r.check === 'revision');
    if (needsRevision && (!values.revision || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(values.revision) || /^0+$/.test(values.revision))) {
      throw Error('Supply --revision with the full lowercase Git commit ID expected by CI.');
    }
    if (!needsRevision && Object.hasOwn(values, 'revision')) throw Error('--revision requires a revision rule.');
    const trace = rules.some(r => r.check === 'covers');
    if (trace && !values.expected) throw Error('This policy requires --expected plan.json.');
    if (!trace && Object.hasOwn(values, 'expected')) throw Error('--expected requires a covers rule.');
    const expected = trace ? read(values.expected, 'expected plan', 16 * 1024 * 1024) : null;
    const input = read(values.artifact, 'artifact', 16 * 1024 * 1024);
    const result = { repo: values.repo, stage, policy_sha256: policy.digest, artifact_sha256: input.digest,
      ...(needsRevision ? { expected_revision: values.revision } : {}),
      ...evaluate(rules, input.value, expected, values.revision) };
    if (values.json) console.log(JSON.stringify(result));
    else {
      console.log(stage + ' · ' + result.status + ' · ' + rules.length + ' rules · ' + result.failed + ' unmet checks');
      for (const row of result.coverage || []) console.log(row.id + ' · ' + row.matched + '/' + row.required + (row.fields ? ' links reported' : ' IDs reported'));
      for (const issue of result.issues) console.log(issue.id + ' · ' + issue.path + ' · ' + issue.message);
      if (result.failed > result.issues.length) console.log('Showing the first 100 issues.');
    }
    return result.failed ? 1 : 0;
  } catch (err) {
    const error = err.code ? usage : err.message;
    if (args.includes('--json')) console.log(JSON.stringify({ status: 'INVALID', error }));
    else console.error(error);
    return 2;
  }
}

module.exports = { run };
