# Đánh giá chất lượng review offline

Dùng `node scripts/review-quality.js all` để phân tích scorecard local, không khởi động
executor hay gọi model. Chạy từ checkout ARW có clone Git tin cậy và dữ liệu dưới
`evals/cases`, `evals/runs` hoặc `evals/java-study`. Có thể dùng `ARW_EVAL_REPO_MAP`
để trỏ tới clone đã di chuyển. Script đọc Git tại SHA của case và tắt lazy fetch.

```powershell
node scripts/review-quality.js audit --corpus main
node scripts/review-quality.js roots --corpus java
node scripts/review-quality.js evidence --corpus main
node scripts/review-quality.js yield --runs 20261202-003908Z-x1x2-48h-multi-phase1
node scripts/review-quality.js simulate --corpus main
node scripts/review-quality.js all --json
node scripts/test.js test/review-quality.test.js
```

`report` và `all` xuất bản tổng hợp. Các lệnh riêng dùng cùng phép kiểm tra đầu vào,
chỉ xuất nhóm kết quả được yêu cầu. `--corpus` nhận `main`, `java` hoặc `all`
(mặc định). `--runs` nhận danh sách ID phân tách bằng dấu phẩy. `--json` trả tóm tắt
một dòng để script khác đọc. `--out` phải là thư mục mới dưới `evals/review-quality`
hoặc ngoài checkout. Mỗi lần chạy mặc định tạo một thư mục mới trong
`evals/review-quality`. Thiếu run được yêu cầu, thiếu toàn bộ dữ liệu, lỗi đọc
scorecard hoặc lệch baseline được kiểm tra sẽ trả mã lỗi. Một lượt bị loại trong
kiểm kê không tự động làm hỏng cả báo cáo.

## Đọc kết quả

1. Mở `final-report.md` và `summary.json`. Kiểm tra số lượt hợp lệ, bị loại và
   tỷ lệ có nhãn trước khi so sánh. Manifest ghi hash mã phân tích, nhãn, scorecard
   và artifact đã đọc. Hash dùng để đối chiếu phiên bản dữ liệu local.
2. Đọc `corpus-audit.json` và `regressions.md` để phân biệt thiếu kết quả, lệch
   commit, lỗi hash, vượt ngân sách và lịch sử chưa lưu hash packet. Chi phí lịch
   sử bị loại được kiểm kê riêng. Raw đời cũ có thể phải dựng lại diff từ Git.
   Tally dùng từng lần chạy, kể cả các repeat. Không cộng corpus Java vào corpus chính.
3. `root-cause-candidates.json` giữ riêng tỷ lệ khớp nhãn, tỷ lệ theo
   `root_cause_id` gốc và phân tích giả định. Chỉ liên kết các nhãn chưa có root
   cùng khớp một finding khi tính độ nhạy. Cùng file, cùng commit sửa hoặc dòng
   chồng nhau chỉ là tín hiệu cần duyệt. Nhãn có cờ excluded vẫn có trong kiểm kê
   và không tính vào mẫu số chấm điểm. Số root bằng 0 nghĩa là chưa có ánh xạ.
4. `stage-yield.json` giữ chi phí từng stage, số nhãn và root chỉ stage đó tìm thấy,
   trạng thái phản biện, phân công và precision theo phần đã phân xử. Thời gian
   hoạt động lấy hợp các khoảng gọi model. Không suy ra đường găng từ tổng thời gian.
   Cột root riêng trên một triệu token chỉ có ý nghĩa trong phần đã xác định root.
5. `comparison.json` ghi khác biệt từng cặp theo cùng case, repeat, SHA, diff,
   phiên bản nhãn, tool, executor, model, effort và workload. Đây là so sánh cấu hình
   lịch sử. Xem cả flags và các lượt bị dừng trước khi suy luận về nguyên nhân.
6. `simulations.json` giữ quyết định S0–S6. Phân biệt chi phí trực tiếp có thể
   tác động và phần tiết kiệm ròng chưa biết. Các case đã dùng đặt giả thuyết
   thuộc nhóm development, các case còn lại dùng đối chiếu hồi cứu. Cả hai nhóm
   đều chưa phải tập giữ kín độc lập.

## Bằng chứng và dữ liệu riêng tư

`evidence-audit.json` chỉ lưu ID, trạng thái, liên kết và fingerprint. Kiểm tra
trích dẫn yêu cầu đúng revision và phạm vi dòng, không chấp nhận mở rộng dòng cuối.
Thiếu source, evidence từ repo liên quan chưa đối chiếu hoặc loại evidence chưa
hỗ trợ được giữ ở trạng thái chưa xác minh. Một trích dẫn đúng không chứng minh
nhận định đúng. Chỉ quyết định có liên kết rõ ràng với finding đã gắn nhãn và
evidence hợp lệ mới được dùng tính TP/FP. Khớp keyword hay dòng gần kề là tín hiệu
cho scorer, không tự chốt đúng sai. Khoảng precision giả định lần lượt mọi finding
chưa phân xử đều sai hoặc đều đúng. Đó không phải khoảng tin cậy thống kê.

Lệnh evidence, report và all xuất gói riêng trong thư mục tạm ngoài checkout.
`blind.json` chứa nội dung review và trích dẫn source, không chứa tên cấu hình.
`key.json` ánh xạ ID về run, case, repeat và hash. `labels.json` để trống cho
người phân xử. Giữ key tách khỏi người chấm. Không đưa gói lên Git, không nhập
tự động vào case gốc. File có thể chứa dữ liệu nhạy cảm của dự án được review.

## Điều kiện chuyển bước

- S1 mất bất kỳ nhãn riêng nào hoặc bỏ phạm vi V0 thì bị loại.
- S2 giữ P0 khi thiếu tín hiệu an toàn. Mô phỏng số job V0 qua huntUnits với
  ngưỡng mặc định 25 file, đối chiếu số job quan sát và ghi rõ khi phải giả định.
  Không lấy token trực tiếp của P0 làm mức tiết kiệm ròng.
- S3 chỉ đo các trích dẫn trùng thực sự có trong prompt phản biện của hai nhóm
  khác nhau. Loại P1 và kết luận mâu thuẫn. S4 đo giao file và liên kết flow,
  S5 đếm dòng MCP lặp trong một attempt. Không cắt evidence theo kết quả này.
- S2 cần giảm ít nhất 20% input, S3 cần giảm 25% input phản biện và S6 cần
  cả hai đạt riêng cùng mức giảm 25% tổng. Mọi phương án phải giữ nguyên các
  nghĩa vụ, evidence và root đã xác nhận. Dữ liệu thiếu hoặc chưa có đối chứng
  độc lập dẫn tới INCONCLUSIVE. Báo cáo offline không bật hoặc thay đổi job thật.

## Quality First

Chạy offline bằng `node scripts/review-quality.js misses --json` để truy vết nhãn
và `node scripts/review-quality.js quality --json` để xuất trọn bộ báo cáo.
`all` cũng bao gồm các báo cáo mới. Không có lệnh nào trong ba lệnh này gọi model.

- `miss-analysis.json` và `miss-analysis.md` ghi mỗi lần một nhãn không khớp
  trên lượt đủ điều kiện. Các lượt chưa hoàn thành được tách thành execution gaps.
  `UNKNOWN` là mặc định. Danh sách ứng viên gồm thiếu phân công, thiếu liên kết
  giữa các unit, reviewer bỏ sót, nhãn mơ hồ, rút nhầm hoặc gộp nhầm.
  Thiếu prompt hay log đọc source không đủ để quy kết thiếu context.
- `finding-lifecycle.json` lưu trạng thái, nguồn, bằng chứng, nhãn khớp và
  revision. Một file được giao cho unit không chứng minh model đã đọc hoặc
  hiểu hành vi. Prompt chứa path và chuỗi tại dòng đầu nhãn dài ít nhất 12 ký tự
  chỉ là tín hiệu. MCP trả dòng trong phạm vi nhãn cũng không chứng minh suy luận.
- `quality-baseline.md` tách workload, cấu hình và giai đoạn. `complexity.json`
  ghi số hunk, file, caller, cạnh, seam, interaction và byte JSON của semantic
  facts. Nhóm trên theo số hunk dùng ngưỡng phân vị 75 của các case khác nhau
  trong từng corpus và workload, nhận cả giá trị bằng ngưỡng. Dưới bốn case
  hoặc thiếu dữ liệu được ghi UNKNOWN. Độ lớn diff chỉ là một chiều độ phức tạp.

### Phân xử

Trong thư mục tạm, `batches.json` liệt kê ID mẫu ngẫu nhiên tối đa 30 finding
hiển thị chưa phân xử mỗi corpus và tối đa 30 finding ưu tiên còn lại.
Hàng ưu tiên xét P1 trước P2 rồi luân phiên các case cùng severity.
`hidden` gồm finding bị rút hoặc ẩn. `controls` là nhóm không có nhãn kỳ vọng,
có thể giao với mẫu khác. Không cộng các nhóm này với nhau để suy ra precision.
Không chia sẻ key hoặc danh sách nhóm với người duyệt mù.

Người duyệt giữ trống mục chưa xác định trong `labels.json`. Ví dụ nhãn đã duyệt

```json
{
  "B1": {"decision":"tp","reason":"Verified against the pinned source","root":"R1","labels":["E1"]},
  "B2": {"decision":"fp","reason":"An upstream guard prevents the trigger"}
}
```

Đọc quyết định bằng `node scripts/review-quality.js quality --adjudications <folder>`,
với cùng tập run. Thư mục chứa key và labels. Chỉ chấp nhận evidence hợp lệ,
hash và fingerprint trùng. Mỗi ID chỉ được duyệt một lần. Root tùy chọn chỉ
dành cho TP với danh sách nhãn xác nhận cùng nguyên nhân, có thể rỗng.
Mapping không thay đổi quy tắc đếm khớp vị trí lịch sử. Giữ gói gốc để tái lập.
Không tự động duyệt finding, sửa case hay ghi vào runs.

### Chế độ review thử nghiệm

`ARW_QUALITY_MODE=standard` giữ luồng cũ. `shadow` liệt kê nghĩa vụ giả định
trong validation và báo cáo, giữ nguyên lịch job. `deep` chỉ dùng cho multi-agent.
Đổi chế độ, giai đoạn hay tool digest cần refresh context. Tắt thử nghiệm bằng
cách trả về standard và refresh. Không tái sử dụng packet của context cũ khi vào deep.

| ARW_QUALITY_STAGE | Công việc bổ sung trong deep |
|---|---|
| flow | Q1, Q2, Q6, Q7 và Q3 tại seam, flow hoặc cạnh liên unit đã biết |
| verify | Thêm Q4, Q5 và kiểm chứng riêng các finding P1–P3 thuộc nhóm cần phản biện |
| full (mặc định) | Thêm Q9 tối đa hai vòng theo nghĩa vụ còn thiếu, dừng khi không tiến triển |

Q10 đối chiếu finding với packet và giới hạn alias trong mọi giai đoạn deep.
Mỗi câu hỏi dùng coverage row đã có. Q3 yêu cầu chứng cứ các phía.
Q7 yêu cầu head và base cho file có sẵn. Thiếu câu trả lời hoặc bằng chứng
là gap. Trích dẫn đúng không bảo đảm kết luận đúng. Các job mới đi qua cùng
validator, repair, preflight, giới hạn ngân sách và kiểm tra frozen hash.
Nếu giới hạn ngăn hoàn thành thì giữ trạng thái chưa xác minh.
Không giảm số job hiện tại để bù chi phí.

### Pilot khi có ngân sách

`config/baselines/matrix-quality.json` định nghĩa A/B/C/D trên Luna. Chỉ chạy
sau khi duyệt ngân sách. Giữ cùng SHA, effort, corpus và cấu hình còn lại.
Chọn Appsmith, Sentry, Mindustry, Java và case sạch. Tách corpus Java,
ticket/SPEC, diff-only và các case chưa dùng để phát triển. Lặp ít nhất ba lần.
Dừng khi lỗi đúng đã xác nhận bị mất hoặc có gap quan trọng. Thiếu lượt,
quota hoặc nhãn độc lập thì chưa kết luận. Đối chiếu recall P1/P2 đã xác nhận
100%, precision mẫu độc lập ít nhất 95%, trùng nguyên nhân tối đa 5%, bằng chứng
hợp lệ và không mất nghĩa vụ. Báo riêng token, repair, thời gian và biến động.
Không tự động bật deep sau thử nghiệm.

Dùng `quality --runs <id-A>,<id-B>,<id-C>,<id-D>` cho đúng một matrix.
`quality-gates.json` đối chiếu cùng case, revision, model, effort, repeat,
môi trường thực thi đã đóng băng và workload. Thiếu đối chứng, thiếu nhãn,
thiếu repeat hoặc chỉ dùng executor giả thì không kết luận. Lỗi đã xác nhận
bị mất hay rút nhầm sẽ dừng phương án đó. Trạng thái REVIEW_HOLDOUT vẫn
cần người kiểm chứng trên tập độc lập. NOT_RUN nghĩa là chưa có lượt deep.
Lệnh offline không tự chạy matrix.
