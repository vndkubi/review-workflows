'use strict';
// A match is a reason to check a domain, never proof of an implemented control.
const rules = [
  ['money', 'amounts?|balances?|charges?|prices?|payments?|refunds?|invoices?|discounts?|fees?|tax(?:es)?|money|currency|tiền|giá|thanh toán|giảm giá|hoàn tiền'],
  ['security', 'auth(?:z|entication|orization)?|permissions?|roles?|tokens?|passwords?|pii|personal data|secrets?|encrypt(?:ed|ion)?|login|owners?(?:hip)?|tenants?|quyền|bảo mật|chủ sở hữu'],
  ['data', 'delet(?:e[ds]?|ion|ing)|purge|migrat(?:e|ion|ing)|corrupt(?:ion)?|backfill|truncate|overwrite|xóa|xoá|di chuyển dữ liệu'],
  ['async', 'async(?:hronous)?|queue|kafka|rabbit|sqs|webhooks?|events?|retry|retries|worker|celery|job|cron|background|poll|hàng đợi|thử lại']
].map(([domain,pattern])=>[domain,new RegExp('(?<![\\p{L}\\p{N}_])(?:'+pattern+')(?![\\p{L}\\p{N}_])','iu')]);

function classifyDimensions(text) {
  const dimensions=[];
  for (const [domain,re] of rules) {
    const hit = re.exec(text) || (domain==='money' && /円|\d+\s*% off/i.exec(text));
    if (hit) dimensions.push({domain, source:'requirement', evidence:hit[0]});
  }
  return dimensions;
}
function classifyRisk(text) {
  return classifyDimensions(text).find(x=>x.domain!=='async')?.domain || 'normal';
}
function domainsOf(item) {
  const text=[item.given,item.when,item.then,item.evidence?.quote].filter(Boolean).join('\n');
  const domains=new Set(classifyDimensions(text).map(d=>d.domain));
  if (item.risk && item.risk!=='normal') domains.add(item.risk);
  return [...domains];
}
module.exports={classifyDimensions,classifyRisk,domainsOf};
