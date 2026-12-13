'use strict';
// Offline only. See docs/lean-benchmark.md.
const fs=require('node:fs'),path=require('node:path');
const {collect,inside,hash}=require('./lean/artifacts');
const {profile}=require('./lean/profile');
const {audit,timing}=require('./lean/t1');

function add(target,source) {
  for (const [k,v] of Object.entries(source)) {
    if (typeof v==='number') target[k]=(target[k]||0)+v;
    else add(target[k]??={},v);
  }
  return target;
}
const pct=(a,b)=>b?(100*a/b).toFixed(2)+'%':'—';
function report(groups,clock) {
  const lines=['# T1 · Replay offline','','Nhóm pilot là tổng E3 và E3plus. A và B chỉ dùng đối chiếu riêng. Mỗi attempt bắt đầu lại bộ nhớ đọc.','','| Nhóm | Input T1 / toàn bộ | Cache T1 | Input resume + repair | Stall | MCP | Đọc mới / trùng một phần / toàn bộ | Dòng trùng / tổng |',
    '|---|---:|---:|---:|---:|---:|---:|---:|'];
  for (const [name,{totals:t}] of Object.entries(groups)) {
    lines.push('| '+[name,t.input+' / '+t.all+' ('+pct(t.input,t.all)+')',t.cache,t.retryInput,t.stalls,t.calls,
      [t.new,t.partial,t.full].join(' / '),t.duplicates+' / '+t.lines].join(' | ')+' |');
  }
  for (const [name,{totals:t,metrics,tools}] of Object.entries(groups)) {
    lines.push('','## '+name,'',t.reads+' lần đọc, '+t.unparsed+' không phân tích được. Có '+t.wide+
      ' lần đọc ≥100 dòng. P1 thu hẹp '+t.narrowed+' lần, mất '+t.rangeLost+' dòng phân biệt. Trong '+t.quotes+
      ' trích dẫn T1, read_lines bao phủ đủ vị trí của '+t.covered+', P1 làm mất '+t.lostQuotes+' trong số đó.',
      '', 'Có '+t.checks+' mục checks trên plan. Chưa xác minh reviewer sẽ thực hiện đủ các mục này sau thay đổi.',
      '','| Encoding | Phép thử | Token MCP gốc | Giảm MCP | Δ / input T1 một lần | Hai nhóm | Giữ đến cuối |',
      '|---|---|---:|---:|---:|---:|---:|');
    for (const [m,{original:a,...variants}] of Object.entries(metrics)) for (const [v,b] of Object.entries(variants)) {
      lines.push('| '+[m,v,a.once,pct(a.once-b.once,a.once),...['once','two','retained'].map(k=>pct(a[k]-b[k],t.input))].join(' | ')+' |');
    }
    const failed=Object.values(metrics).every(x=>['range','reuse'].every(k=>x.original.once>0 && x[k].once>0.75*x.original.once));
    lines.push('',failed?'**Dừng cả hai hướng** vì không đạt ngưỡng giảm 25% token MCP trên cả hai encoding.':'Cần kiểm tra thêm trước khi quyết định.');
    lines.push('','| Tool | Lượt | Token một lần o200k | Token giả định giữ đến cuối |','|---|---:|---:|---:|');
    for (const [tool,x] of Object.entries(tools).sort((a,b)=>b[1].retained-a[1].retained))
      lines.push('| '+[tool,x.calls,x.once,x.retained].join(' | ')+' |');
  }
  lines.push('','## Diễn giải','',
    'P1 (range) giữ vùng thay đổi duy nhất nằm trọn trong lần đọc rộng và 5 dòng hai bên. P2 (reuse) tham chiếu nội dung đã trả về trong cùng attempt. Chỉ dùng log gốc để chọn vùng.',
    '', 'wideCeiling giả định bỏ toàn bộ phản hồi ≥100 dòng. repeatCeiling bỏ mọi dòng trùng và cả header của lượt có trùng. Hai kịch bản này chỉ ước lượng trần cho đúng nhóm dữ liệu được chọn.',
    '', 'Input resume có thể bao gồm công việc đã làm trước khi bị treo. Không coi toàn bộ số này là chi phí dư. P2 giả định truy xuất được kết quả cũ theo số thứ tự. Chưa đo khả năng model tìm lại đúng dòng.',
    '', 'Các cột cuối chia chênh lệch token mô phỏng cho input lịch sử gồm cache. Nhóm lệnh MCP không tương đương lượt suy luận. Chưa tính đọc bù, hướng dẫn mới hoặc thay đổi hành vi model.',
    '', 'p95 chạy cả hai phép biến đổi cùng phân tích trên một attempt có MCP là '+clock.p95.toFixed(3)+' ms. Không gồm tokenizer, git hoặc Luna. Chưa đo thay đổi wall time hay chất lượng review.',
    '', 'Điều kiện cần để xem xét tiếp là giảm ≥25% text MCP và ≥15% input mô phỏng. Không tự động chạy model.','');
  return lines.join('\n');
}

async function main() {
  const root=path.resolve(process.argv[2]||'evals/java-study/runs');
  const names=['E3','E3plus','A','B'];
  const ids=names.map(n=>{
    const suffix=n.startsWith('E')?'-java-pilot-improvement-'+n:'-java-fast-hypothesis-h01v1-target-'+n;
    const matches=fs.readdirSync(root).filter(id=>id.endsWith(suffix));
    if(matches.length!==1) throw Error('Expected one run for '+suffix);
    return matches[0];
  });
  const {runs,problems}=await collect(root,ids);
  for (const run of runs) profile(run,problems);
  if (problems.length) throw Error(problems.join('\n'));
  const encoders={};
  for (const name of ['o200k_base','cl100k_base']) {
    const enc=require('js-tiktoken').getEncoding(name),cache=new Map();
    encoders[name]=s=>{
      if (!cache.has(s)) cache.set(s,enc.encode(s,[],[]).length);
      return cache.get(s);
    };
  }
  const groups={},cases=[],items=[];
  for (const [i,run] of runs.entries()) for (const x of run.cases) {
    const base=inside(inside(root,run.id),x.c.run_dir);
    const bytes=fs.readFileSync(inside(base,'static.json')),s=JSON.parse(bytes);
    run.hashes.push(hash(bytes));
    if (s.head!==x.c.inputs.head||s.base!==x.c.inputs.base) throw Error('Static SHA mismatch');
    const jobs=x.jobs.filter(j=>j.job==='packets/technical/T1.json');
    if (!jobs.length || jobs.some(j=>j.unit?.id!=='T1')) throw Error('Expected T1');
    const changed=s.impact.changed;
    items.push({jobs,changed});
    const result=audit(jobs,changed,x.t1Evidence,encoders);
    result.totals.all=x.c.cost.input_tokens;
    cases.push({key:x.key,...result});
    add(groups[names[i]]??={},result);
    if (i<2) add(groups.pilot??={},result);
  }
  const clock=timing(items);
  const parent=path.resolve(root,'../../lean-review');
  fs.mkdirSync(parent,{recursive:true});
  const dir=fs.mkdtempSync(path.join(parent,'t1-'+Date.now()+'-'));
  fs.writeFileSync(path.join(dir,'audit.json'),JSON.stringify({ids,hashes:runs.map(r=>r.hashes),
    node:process.version,clock,groups,cases},null,2)+'\n');
  fs.writeFileSync(path.join(dir,'report.md'),report(groups,clock));
  console.log(dir);
}
main().catch(e=>{console.error(e.stack.slice(0,500));process.exitCode=1;});
