'use strict';

// https://github.com/nodejs/Release/blob/main/schedule.json
// Keep engines and the CI matrix aligned when adding or retiring a line.
const retirement = { 22: '2027-04-30', 24: '2028-04-30', 26: '2029-04-30' };

function supportsNode(version = process.versions.node, today = new Date().toISOString().slice(0, 10)) {
  const match = /^(\d+)\.\d+\.\d+$/.exec(version);
  const end = match && retirement[match[1]];
  return Boolean(end && today < end);
}

module.exports = { supportsNode };
if (require.main === module) process.exitCode = supportsNode() ? 0 : 1;
