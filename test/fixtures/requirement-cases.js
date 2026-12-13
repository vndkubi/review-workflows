'use strict';
// Independent expectations. Only text is supplied to extraction. Last two per group held out.
const groups = {
  simple: [
    ['Display title',''], ['Show price','money'], ['Show order history',''],
    ['Hiển thị giá sản phẩm','money'], ['Sort rows by date','']
  ],
  multi: [
    ['Require permission to refund and delete invoice','money security data','ownership'],
    ['Require permission to delete record','security data','concurrency'],
    ['Only the owner can request a refund','money security','rounding'],
    ['Delete a payment after retry','money data async','partial_failure'],
    ['Kiểm tra quyền khi xóa giao dịch thanh toán','money security data','ownership'],
    ['Queue a payment after login','money security async','currency'],
    ['Only admin role may overwrite a balance','money security data','partial_failure'],
    ['Check token before webhook delivery','security async','ownership']
  ],
  missing: [
    ['TODO: currency rounding retry for payment','money async','currency'],
    ['Payment in unspecified currency','money','currency'],
    ['Role check TBD','security','authz_denial'],
    ['Delete row, TODO: rollback','data','partial_failure'],
    ['Permission required, tenant rules pending','security','ownership']
  ],
  contradiction: [
    ['Allow refund and deny refund','money','currency'],
    ['Allow delete and forbid delete','data','concurrency'],
    ['Accept payment and reject payment','money','idempotency'],
    ['Permit login and block login','security','ownership'],
    ['Enable retry and disable retry','async','duplicate_delivery']
  ],
  boundary: [
    ['Reject negative amount','money','currency'], ['Round price to cents','money','idempotency'],
    ['Reject zero balance','money','rounding'], ['Không nhận số tiền âm','money','currency'],
    ['Cap discount at 20%','money','rounding']
  ],
  transition: [
    ['Pending becomes approved',''], ['Paid orders allow refund','money','currency'],
    ['Draft becomes final',''], ['Open becomes closed',''], ['Closed orders cannot be reopened','']
  ],
  sequence: [
    ['Retry payment once','money async','rounding'], ['Ignore duplicate event','async','timeout_or_order'],
    ['Queue receipt','async','duplicate_delivery'], ['Run background job','async','timeout_or_order'],
    ['Retry failed webhook','async','duplicate_delivery']
  ],
  ownership: [
    ['Only the owner can view','security','authz_denial'],
    ['Deny access across tenant boundaries','security','malformed_input'],
    ['Require login','security','ownership'], ['Chỉ chủ sở hữu được xem','security','malformed_input'],
    ['Validate role','security','ownership']
  ],
  legacy: [
    ['Preserve API v1',''], ['Keep previous invoice format','money','currency'],
    ['Migrate existing rows','data','partial_failure'], ['Old tokens remain valid','security','ownership']
  ],
  clean: [['Display author biography',''], ['Show feedback',''], ['Generate report','']]
};
module.exports = Object.entries(groups).flatMap(([group, rows]) => rows.map(([text, labels, gap], i) => ({
  id: group+'-'+(i+1), group, split: i < rows.length-2 ? 'dev' : 'held',
  text, domains: labels.split(' ').filter(Boolean), gap: gap || null
})));
