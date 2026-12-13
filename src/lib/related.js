'use strict';
// Related repositories (BFF, shared libraries, other services, apps) that a
// review reads but never reviews. Each is read at one revision: the ref the
// team pins in config/repos.json ("related": [{ "repo": "acme/bff", "ref":
// "v1.4.0" }]), or its checkout's HEAD. The revision is resolved to a sha and
// frozen with the context, so a quote from that repository is checked
// against the same code the reviewer read, whatever its checkout holds later.
const fs = require('node:fs');
const path = require('node:path');
const git = require('./git');

// entries: "owner/name" | absolute path | { repo | path, ref, role, refs }.
//   role: "upstream" (a library this repository builds on) | "downstream" (a
//         client of it: web, mobile, another service); informational.
//   refs: more revisions to read (["HEAD", "v3.2"]); each resolves to a sha.
//         The primary one (ref, else the first of refs, else HEAD) stays the
//         top-level sha, so callers that read only { dir, sha } are unchanged.
// repos: configured repositories ({ "owner/name": { checkout } }).
// Returns [{ name, dir, ref?, sha, role?, resolved_refs? }] or [{ name, error }] per entry.
const ROLES = ['upstream', 'downstream'];

function shaOf(dir, ref) {
  const sha = String(git.git(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowFail: true }) || '').trim();
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

function resolveRelated(entries, repos = {}) {
  return (entries || []).map((entry) => {
    const spec = typeof entry === 'string' ? (path.isAbsolute(entry) ? { path: entry } : { repo: entry }) : entry || {};
    let name;
    let dir;
    if (spec.repo) {
      name = spec.repo;
      dir = repos[spec.repo] && repos[spec.repo].checkout;
    } else if (spec.path && path.isAbsolute(spec.path)) {
      name = spec.name || path.basename(spec.path);
      dir = spec.path;
    }
    if (!name) return { name: String(entry), error: `${JSON.stringify(entry)}: give "owner/name", an absolute path, or { "repo" | "path", "ref" }` };
    if (!dir || !fs.existsSync(dir)) return { name, error: `${name}: not a configured repository with a checkout, nor an existing directory` };
    if (spec.role != null && !ROLES.includes(spec.role)) return { name, error: `${name}: role ${JSON.stringify(spec.role)} must be upstream or downstream` };
    if (spec.refs != null && (!Array.isArray(spec.refs) || !spec.refs.length || spec.refs.some((r) => typeof r !== 'string' || !r))) return { name, error: `${name}: refs must be a list of revisions (["HEAD", "v3.2"])` };
    const ref = spec.ref || (spec.refs ? spec.refs[0] : 'HEAD');
    const sha = shaOf(dir, ref);
    if (!sha) return { name, error: `${name}: ref "${ref}" does not resolve in its checkout` };
    let resolvedRefs = null;
    if (spec.refs) {
      resolvedRefs = [];
      for (const r of spec.refs) {
        const s = shaOf(dir, r);
        if (!s) return { name, error: `${name}: ref "${r}" does not resolve in its checkout` };
        resolvedRefs.push({ ref: r, sha: s });
      }
    }
    return { name, dir, ...(spec.ref || spec.refs ? { ref } : {}), sha, ...(spec.role ? { role: spec.role } : {}), ...(resolvedRefs ? { resolved_refs: resolvedRefs } : {}) };
  });
}

// Source files of a related repository at its frozen revision.
function filesAt(dir, sha, re = /\.(java|py|tsx?|jsx?|mjs|cjs|go|kts?|swift|rs)$/i, max = Infinity) {
  const all = String(git.git(dir, ['ls-tree', '-r', '--name-only', sha], { allowFail: true }) || '').split('\n').filter((f) => f && re.test(f));
  return all.slice(0, max);
}

function freezeRelated(entries) {
  return entries.map(r => {
    const refs = [...new Set([r.sha, ...(r.resolved_refs || []).map(x=>x.sha)])].sort();
    return { name:r.name, dir:path.resolve(r.dir), sha:r.sha, ...(refs.length>1 ? { source_refs:refs } : {}) };
  });
}

function evidenceSha(r, id) {
  if (!r) return null;
  if (!id) return r.source_refs?.length > 1 ? null : r.sha;
  return (r.source_refs || [r.sha]).includes(id) ? id : null;
}
module.exports = { resolveRelated, filesAt, freezeRelated, evidenceSha };
