'use strict';

// Read an operator-selected run only. Never invoke its executor or follow
// paths supplied by a benchmark contract. Export a compact receipt binding.
const path = require('node:path');
const fs = require('node:fs');
const {readJson,sha256Value,sha256File} = require('../../src/lib/util');
const {verifyArtifacts} = require('../../src/lib/artifacts');
const {receiptsOf} = require('../../src/lib/eval-measure');
const {revisionDir,loadContext} = require('../../src/lib/freeze');
const {check} = require('./store');

function usage(receipts) {
  return receipts.map(r=>({model:r.model,input:r.usage?.input_tokens,output:r.usage?.output_tokens}));
}

function capture(dir) {
  dir=path.resolve(dir);
  const file = name => path.join(dir,name);
  check(!fs.existsSync(file('invalidated.json')),'G18_INVALIDATED');
  let receipts,revision,base,execution,tool,source,status,spec=null;
  if (fs.existsSync(file('manifest.json'))) {
    const {readReport}=require('../../src/lib/repository-store');
    check(path.basename(path.dirname(dir))==='repositories','EXPECTED_REPOSITORY_DIRECTORY');
    const report=readReport(path.basename(dir),path.dirname(path.dirname(dir)));
    const {config,plan}=readJson(file('manifest.json'));
    check(/^[a-f0-9]{16}$/.test(report.context_id) && sha256Value(config)===report.context_digest &&
      report.sha===plan.sha && plan.digest===report.scope_digest,'G18_REPOSITORY_CONTEXT');
    const groups=readJson(path.join(revisionDir(dir,report.context_id),'receipts.json'));
    check(sha256Value(groups)===report.receipts_sha256,'G14_REPOSITORY_RECEIPTS');
    receipts=Object.values(groups).flat();
    execution=config.execution;
    tool=config.tool_sha256;
    revision=report.sha;
    base=null;
    status=report.status;
    source=sha256Value(report);
  } else {
    const run=readJson(file('run.json'));
    const pointer=readJson(file('review/context.json'));
    check(run.kind==='pr-review' && /^[a-f0-9]{16}$/.test(pointer.context_id) &&
      !fs.existsSync(file('raw-review.json')),'G08_ARW_RUN_REQUIRED');
    const folder=revisionDir(dir,pointer.context_id);
    const v=readJson(path.join(folder,'validation.json'));
    const body=loadContext(dir);
    check(body.context_id===pointer.context_id && v.context_id===body.context_id &&
      body.source.head_sha===run.identity.head_sha && body.source.base_sha===run.identity.base_sha,'G18_PR_CONTEXT');
    const approved=body.inputs?.filter(x=>x.id==='spec') || [];
    if (approved.length) {
      check(approved.length===1 && approved[0].kind==='requirement' &&
        approved[0].sha256===sha256File(path.join(folder,'inputs','spec.txt')),'G04_SPEC');
      spec=approved[0].sha256;
    }
    verifyArtifacts(dir,v,run);
    receipts=receiptsOf(dir);
    execution=body.execution;
    tool=body.tool_sha256;
    revision=body.source.head_sha;
    base=body.source.base_sha;
    status=v.status;
    source=run.validation_sha256;
  }
  check(receipts.length && receipts.every(r=>!r.missing_usage && r.usage),'G14_USAGE_UNKNOWN');
  return {engine:'arw',executor:execution.executor,model:execution.model,effort:execution.effort,
    revision,base,spec,tool,source:sha256Value({source,receipts}),status,
    usage:usage(receipts)};
}

module.exports={capture,usage};
