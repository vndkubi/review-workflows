'use strict';
if(process.argv[2]!=='fixtures')throw Error('Expected fixtures');
require('node:child_process').execFileSync(process.execPath,['scripts/test.js','test/evidence-links.test.js','test/e2e.test.js'],{stdio:'inherit'});
