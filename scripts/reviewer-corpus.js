'use strict';
// Export selected historical attempts from separate runs roots into a new
// local comparison file. Never update a gate, current pointer or attempt.
const fs = require('node:fs');
const path = require('node:path');
const { capture, bundle, readBundle } = require('../src/web/reviewer-archive');

function exportCorpus(file, dirs) {
  if (!file || !dirs.length) throw Error('Expected output file and reviewer attempt directories');
  const data = bundle(dirs.map(d => capture(path.resolve(d))));
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,JSON.stringify(data),{flag:'wx',mode:0o600});
  return readBundle(file);
}
if (require.main === module) {
  const [file,...dirs] = process.argv.slice(2);
  for (const a of exportCorpus(file,dirs))
    console.log(a.repo,a.pr,a.study,a.id,a.head.slice(0,12),a.status,a.files.join('/'),a.usage.missing);
}
module.exports = { exportCorpus };
