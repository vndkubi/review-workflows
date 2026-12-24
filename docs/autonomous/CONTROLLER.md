# Controller v1 — chạy và kiểm chứng

Đọc [Charter](./ENGINEERING_CHARTER.md) và [chính sách phát hành](./RELEASE.md). Đây là CLI nhập phép đo. Không tự chọn PR, gọi model, chạy lệnh trong artifact, nhận quyết định REVIEW hay gửi báo cáo. Dùng Node 20+ và Git như ARW. Dùng bản controller tin cậy riêng, cố định revision cho cả vòng. Mọi ví dụ dưới đây chạy từ PowerShell tại thư mục mã tin cậy.

```powershell
node scripts/experiment.js --help
node scripts/test.js test/autonomous-cli.test.js test/autonomous-controller.test.js test/autonomous-git.test.js test/autonomous-measure.test.js
```

## Cấu trúc và trạng thái

```text
1. Interface       CLI + JSON → lệnh, ID và input
2. Orchestration   validate → compare → render → gate → commit → push → verify
3. Data            runs/autonomous/{checkpoint.json,sequence.json,objects/,reports/,scratch/}
4. Reliability     khóa driver theo PID, atomic rename, Git tree, Ed25519, đọc SHA
```

Trước đây ARW xác minh packet, ngữ cảnh review và quyết định SPEC/REVIEW. Lớp mới điều phối thử nghiệm thay đổi chính ARW. Không sửa các quyết định cũ.

| Lệnh | Điều kiện và trạng thái sau lệnh | Khi gián đoạn |
|---|---|---|
| init | main sạch, tạo B0 và B* từ cùng tree | Đọc history, không khởi tạo đè |
| register | Hợp đồng hợp lệ và baseline hiện tại → REGISTERED | Giữ nguyên hợp đồng, đổi giả thuyết hoặc điều kiện thì dùng ID mới |
| freeze | Có thay đổi Git → CANDIDATE_FROZEN | Sai tree thì invalidate và đo lại |
| reserve | Còn ngân sách, còn lượt holdout → MEASUREMENT_PENDING | Coi usage chưa rõ ngay khi giữ chỗ |
| measure | Nhập receipt và bằng chứng → EVALUATED, DISCARDED, INCONCLUSIVE hoặc INVALIDATED | Chỉ đối soát lại dữ liệu của yêu cầu ban đầu nếu còn pending |
| report | Tạo hoặc tái tạo báo cáo, chỉ KEEP chuyển REPORT_READY | Kiểm tra byte báo cáo và digest |
| authorize, gate | Gắn chữ ký, tính lại RELEASE_ELIGIBLE hoặc BLOCKED, không đổi baseline | Kiểm lại scope, stage và hash |
| commit | COMMIT_PENDING → COMMITTED | resume kiểm tra parent và tree hoặc trả về REPORT_READY nếu chưa có commit |
| push | PUSH_PENDING → BASELINE_PROMOTED trong cùng lần ghi với PUSH_VERIFIED | Chỉ verify-remote sau khi kiểm tra tình huống |
| verify-remote | SHA bằng commit đã đo thì lưu receipt và nâng B*. Nếu vẫn là parent, quay lại COMMITTED | SHA khác hoặc không đọc được thì giữ pending. Không tự push lại |

status ID xem checkpoint, history xem lịch sử chung, resume ID trả bước kế tiếp, không gọi model. invalidate ID hủy vòng chưa có yêu cầu đang chờ hoặc commit. Hết chi phí, lỗi nguồn hoặc đổi dữ liệu cần giữ lại cả vòng cũ. Nếu không thể đối soát, giữ pending và chuyển sang việc độc lập. Không xóa lock của chủ đang chạy. Khi checkpoint hỏng, cô lập checkout và đối chiếu bản sao đã tin cậy cùng lịch sử, receipt, SHA thực trước khi khôi phục. Không sửa tay checkpoint để vượt gate.

## Khởi tạo lần đầu

1. Chủ dự án xem diff bootstrap, kiểm tra test, tự phê chuẩn và lưu revision tin cậy. Không gọi init trên checkout có công việc dở. Chọn **một** clone riêng trên main, có origin đã kiểm tra và runs/ bị ignore. Dùng cùng registry cho mọi vòng, không chia sẻ qua network filesystem. Không dùng worktree liên kết. Không ghi input bên trong cây source.
2. Trong ví dụ, đặt biến môi trường ARW_EXPERIMENT_REPO trỏ tới clone đích. Thư mục inputs bên ngoài cả hai kho chứa các tệp JSON của người điều phối. Chính sách mô phỏng mẫu là `{"schema_version":1,"mode":"simulation","required":["correctness"],"maxUses":1}`. Mô phỏng không đi qua cổng phát hành. Test tích hợp ký bằng khóa nhất thời và mô phỏng hai người xác nhận trong thư mục khác.
3. Với live, tạo registry mới trên clone tin cậy khác. Người vận hành đối chiếu `git rev-parse HEAD` và `git remote get-url --push origin` với bản đã duyệt. Policy phải có mode live, head, remote, danh sách required chính thức, maxUses và hai **public key** Ed25519 PEM khác nhau trong reviewer và approver. Giữ private key ngoài controller. Chưa có ngân sách hay người xác nhận thì chỉ dùng mô phỏng.

```powershell
$repo = $env:ARW_EXPERIMENT_REPO
node scripts/experiment.js --repo $repo init ../inputs/policy.json
node scripts/experiment.js --repo $repo register loop1 ../inputs/contract.json
# Chỉ sau khi đăng ký mới triển khai thay đổi ở clone đích
node scripts/experiment.js --repo $repo freeze loop1
node scripts/experiment.js --repo $repo reserve loop1 ../inputs/budget.json
node scripts/experiment.js --repo $repo status loop1
```

## Hợp đồng dữ liệu

Xem [fixture thực thi được](../../test/fixtures/autonomous.js) và [ví dụ gọi CLI bằng tiến trình riêng](../../test/autonomous-cli.test.js). Có thể in mẫu bằng `node -e "console.log(JSON.stringify(require('./test/fixtures/autonomous').fixture(null,()=>null).contract,null,2))"`. Không chuyển fixture thành số đo live.

- contract v1 khóa objective, hypothesis, variable, control, workload, groundTruth, model, configuration, primary, minimum, sampleRationale, minCases, repetitions, noise, stop, rollback, budget, holdout, maxUses, obligations và cases. cases gồm repo và revision đầy đủ cho từng ca. Dùng định danh nội dung của manifest bất biến cho configuration, groundTruth và workload. Manifest do bên xác nhận giữ, phải bao gồm base/head, profile, dependency, runtime, giá và cấu hình ngoài Git có liên quan. Controller chỉ so khớp ID này, trách nhiệm đối chiếu với môi trường thực thuộc người ký.
- Primary là tokens (giảm tuyệt đối mỗi lượt), precision, recall hoặc coverage (tăng tuyệt đối theo tỷ lệ 0–1). Các chỉ số khác là secondary. Mọi cặp phải không giảm cả ba chỉ số chất lượng. Kiểm tra obligations riêng cho yêu cầu không được phép thiếu. Chính sách paired-range áp dụng duy nhất trên tập cố định, tối thiểu hai ca khác nhau và hai lần mỗi ca. Không coi số lần lặp là số PR độc lập. Khoảng quan sát cắt ngưỡng thì INCONCLUSIVE, dưới ngưỡng toàn bộ hoặc vi phạm chất lượng thì DISCARD. Thiếu dữ liệu bắt buộc thì INCONCLUSIVE. Đây không phải phép suy luận thống kê cho tổng thể.
- budget.json ví dụ `{"tokens":1500}`. Một lần giữ chỗ cho toàn bộ ba nhánh và retry. Trừ luôn một lượt holdout, kể cả gián đoạn. Đổi tên tập nhưng dùng lại repo và revision vẫn bị tính lượt. Không kiểm soát được alias repo hay rò rỉ ngoài registry. Không tự quy đổi token thành tiền, không gộp với chi phí engineering.
- Lấy nguyên identity từ freeze. Mỗi JSON nguồn mang identity đó. Dùng `node scripts/experiment.js --repo $repo put ../inputs/offline.json` cho từng object. Lưu cặp file và hash trả về vào data.json dưới offline, labels, assurance, measurement và thêm kind bằng mode. Các file được lưu theo SHA-256 trong objects, không lấy đường dẫn tùy ý từ JSON.
- offline gồm command, exit, passed, failed, source. assurance.checks gồm id, status, source. labels gồm evaluator, groundTruth và scores theo run với tp, fp, expected, covered, required, source. measurement gồm kind, holdout, workload, groundTruth và rows. Mỗi hàng khớp arm (b0, best, candidate), tree, repo, revision, rep từ 1, model, configuration, run, status, attemptCount và receipts có ID duy nhất, status, usage.input_tokens và usage.output_tokens. Giữ retry thất bại trước lần cuối thành công. Lượt kết thúc lỗi chặn quyết định và cần đối soát. Không gửi lại inference để điền thiếu.
- source trỏ tới hồ sơ gốc được giữ lâu dài. Người đánh giá độc lập phải đối chiếu log đầy đủ, tính độc lập của oracle, kết quả UI nếu áp dụng, trường hợp bỏ sót attempt, phân tách tập và nguồn Luna thật. Chữ ký xác nhận trách nhiệm đó. Controller không kiểm chứng thay nhà cung cấp.

```powershell
node scripts/experiment.js --repo $repo measure loop1 ../inputs/data.json
node scripts/experiment.js --repo $repo compare loop1
node scripts/experiment.js --repo $repo report loop1
node scripts/experiment.js --repo $repo gate loop1
node scripts/experiment.js --repo $repo resume loop1
node scripts/experiment.js --repo $repo history
```

## Quyền phát hành

Chỉ stage chính xác các file đã duyệt, luôn theo đường dẫn. Adapter dùng bản sao index và cây làm việc qua Git để tính tree gồm tracked và untracked không bị ignore. Loại trừ tệp riêng tư theo [git.js](../../scripts/autonomous/git.js), từ chối nếu chúng ở index. Không hỗ trợ symlink, submodule, conflict, sparse checkout hoặc filter không tái lập. Chuẩn hóa Git có thể khác byte thô. Dùng clone và hooks tin cậy. Kiểm tra riêng nội dung untracked trước khi phát hành công khai.

Dùng `authorize loop1 ../inputs/approval.json` với JSON chỉ có message theo quy ước commit. Lần đầu dự kiến BLOCKED. Kiểm tra scope trả về, bao gồm parent, nhánh, remote, identity, hash kết quả, tham chiếu, báo cáo và message. Hai người kiểm tra độc lập ký lần lượt chuỗi UTF-8 hex sign.review và sign.release theo Ed25519, không thêm newline. Đưa chữ ký base64 vào review và release, giữ nguyên message và gọi lại authorize. Gate tự tính lại các giá trị. Chỉ thao tác tiếp nếu người dùng đã cho phép. Không giao quyền ký cho model.

- `gate ID` chỉ tư vấn. `commit ID` và `push ID` bắt buộc kiểm tra lại. Chỉ push và verify-remote cần kết nối Git. Push chỉ đẩy đúng SHA tới main khi remote còn ở parent, không force. Dùng chính sách remote riêng để bảo vệ trước thao tác bên ngoài và các cuộc đua giữa nhiều máy.
- JSON exit 0 khi lệnh hoàn thành, 2 khi gate hoặc authorize bị chặn hoặc phép đo chưa đạt, 1 khi lỗi lệnh hoặc thao tác bị từ chối. Đọc phase, reasons và history trước khi thử tiếp. Sau khi nâng B*, dùng status và history xem receipt. Gate cho thao tác mới sẽ bị chặn.
- `scratch ID` sau freeze tạo thư mục riêng. `cleanup ID --dry-run` chỉ xem, `cleanup ID --apply` chỉ xóa thư mục rỗng ngoài marker đúng chủ và vòng đã đóng. Không tự dò tiến trình hay worktree tùy ý. Dừng tác vụ, xác minh không còn tham chiếu và giữ chứng cứ ngoài scratch. Có tệp khác thì từ chối. Không xóa objects hoặc reports.
- Khóa PID có phạm vi một máy. sequence phát hiện checkpoint cũ nếu mốc riêng còn nguyên. Không bảo vệ khỏi sửa cả registry lẫn mốc, mất đĩa hoặc quản trị viên thay khóa. Sao lưu cả registry ngoài checkout. Tệp checkpoint tăng theo lịch sử, ghi lại toàn bộ khi chuyển bước. Không chạy nhiều controller trên các bản sao registry riêng cho cùng baseline.
