'use strict';
const { sha256 } = require('./util');
// Only compared after both full commit IDs match. Keep original bytes for freeze.
function comparableDiff(patch) {
  return sha256(patch.replace(/^index ([a-f0-9]{7})[a-f0-9]*\.\.([a-f0-9]{7})[a-f0-9]*(?= [0-7]{6}$|$)/gm, 'index $1..$2'));
}
module.exports = { comparableDiff };
