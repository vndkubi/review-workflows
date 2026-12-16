'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');

function main(build, render, extra = []) {
  try {
    const options = Object.fromEntries(['out', 'json', ...extra].map(k => [k, { type: 'string' }]));
    const { values } = parseArgs({ options });
    const seen = new Set();
    for (const file of [values.out, values.json]) {
      if (file === undefined) continue;
      const dest = path.join(fs.realpathSync(path.dirname(file)), path.basename(file));
      const key = process.platform === 'win32' ? dest.toLowerCase() : dest;
      if (!file || seen.has(key) || fs.lstatSync(dest, { throwIfNoEntry: false })) {
        throw new Error('Output already exists or invalid: ' + file);
      }
      seen.add(key);
    }
    const report = build(values);
    const md = render(report).trimEnd() + '\n';
    if (values.out) fs.writeFileSync(values.out, md, { flag: 'wx' });
    else process.stdout.write(md);
    if (values.json) fs.writeFileSync(values.json, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  } catch (err) {
    console.error(err.message);
    process.exitCode = 2;
  }
}
module.exports = { main };
