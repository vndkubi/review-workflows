'use strict';
// Only for the repository review contract; no code is executed from the target.
function answer(prompt) {
  const unit = /^REPOSITORY (?:REVIEW|ASSESSMENT) (U\d+) at commit /.exec(prompt)[1];
  const block = name => JSON.parse(prompt.split('<<<UNTRUSTED ' + name + ' ')[1].split('\n')[1]);
  const ranges = block('REPOSITORY');
  const text = line => Array.isArray(line) ? line[1] : line;
  const refs = ranges.map(part => {
    const index = Math.max(0, part.lines.findIndex(line => text(line).trim()));
    if (Array.isArray(part.lines[index])) return {id:part.id, ref:part.lines[index][0]};
    return {id:part.id, line:part.start+index, quote:part.lines[index]};
  });
  if (prompt.startsWith('REPOSITORY ASSESSMENT')) {
    return { unit, assessments:block('CLAIMS').map(f => ({
      id:f.id, verdict:'supported', reason:'The same input is processed twice.', evidence:f.evidence,
    })) };
  }
  const rows = refs.map(ref => ({ ...ref, verdict:'reviewed', note:'Checked handling of repeated requests.' }));
  const findings = refs.filter((e,i)=>(e.quote ?? ranges[i].lines.find(line=>line[0]===e.ref)[1]).includes('writeTwice')).map(e=>({
    severity:'P2',title:'Duplicate order',trigger:'A request returns success',impact:'Two rows persist',
    fix:'Persist once',evidence:[e],
  }));
  return { unit, rows, findings };
}
module.exports = async opts => ({
  ok:true, output:JSON.stringify(answer(opts.prompt)), exit_code:0, elapsed_ms:10,
  model:opts.model, prompt_bytes:Buffer.byteLength(opts.prompt), turns:1, commands:0, mcp_calls:0,
  usage:{input_tokens:10,cached_input_tokens:0,output_tokens:5,reasoning_output_tokens:0},
});
module.exports.answer = answer;
