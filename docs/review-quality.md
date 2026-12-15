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
