# Kiểm chứng nghiệp vụ và chi phí trong ARW

## Cách đọc kết quả

Mỗi acceptance criterion có thể liên quan tới nhiều nhóm rủi ro. Trường `risk` cũ vẫn dùng cho các consumer cũ. Runtime trích `risk_dimensions` từ trích dẫn đã kiểm tra. Một từ khóa kích hoạt câu hỏi cần xác minh. Ví dụ, cụm “refund invoice” không quy định quy tắc làm tròn. Ghi chú TODO hoặc câu trả lời của một AC khác không đóng câu hỏi đó.

`spec.json` có `dimensions` theo AC. `ABSENT` là chưa thấy đề cập, `MENTIONED` là có tín hiệu, `SPECIFIED` là khớp mẫu hành vi cụ thể, `CONFLICT` là mâu thuẫn trong bảng quy tắc và `UNKNOWN` là chưa xác định. Các mẫu nhận diện hữu hạn có thể bỏ sót cách diễn đạt khác, đặc biệt với văn bản đa ngôn ngữ. Luôn đọc lại nguồn trước khi duyệt SPEC. `SPECIFIED` không xác nhận implementation. Strict mode tiếp tục yêu cầu xử lý thiếu sót về tiền và bảo mật trước khi áp dụng chính sách tự duyệt SPEC.

### Luồng ticket

```text
Ticket → AC có nguồn → SPEC / lightweight → analysis nếu đủ điều kiện
       → handoff.md + implementation-handoff.json → consumer chỉ đọc
```

Handoff chứa digest của requirements, SPEC, analysis và oracle, cùng revision nếu checkout sạch. `READY_FOR_PLANNING` chỉ thể hiện đủ đầu vào để lập kế hoạch. Quyền implement luôn là false. Khi đọc, cung cấp các input đáng tin cậy và quyết định SPEC hiện tại cho `consumeHandoff`. Nếu thiếu checkout hoặc bằng chứng thì giữ gap. Không lấy dữ liệu trong JSON làm nguồn tự chứng thực. Các test trong handoff là đề xuất chưa chạy.

### Kiểm tra invariant bằng quan sát do người dùng cung cấp

Những dòng yêu cầu có cú pháp rõ ràng có thể tạo candidate trong oracle.invariants. Các dạng hỗ trợ gồm giới hạn số nguyên, duy nhất, quyền sở hữu, chuyển trạng thái, tính lặp an toàn, rollback, bảo toàn tổng và nhất quán. Phần còn lại cần con người đọc. Mọi candidate đều giữ trích đoạn gốc và AC. Không thực thi biểu thức tùy ý.

Chạy `node scripts/invariant-compare.js <implementation-handoff.json> <observations.json>`. Dữ liệu quan sát cần base bằng source_revision, head là SHA đầy đủ, oracle_digest khớp và mảng observations. Mỗi phần tử gồm id candidate, base và head chứa các trường quan sát. Ví dụ với quy tắc `refund <= paid`, mỗi quan sát gồm hai số nguyên refund và paid theo cùng đơn vị. Thiếu giá trị hoặc số không an toàn trả về UNKNOWN. Kết quả UNVERIFIED chỉ hỗ trợ điều tra. Công cụ không tự chạy test hoặc xác thực chữ ký của dữ liệu quan sát.

Trong chế độ review, SPEC mới có thể bổ sung các tổ hợp ba chiều cho rule thuộc nhóm rủi ro có ít nhất ba biến bị ràng buộc. Dùng một tổ hợp đã khớp rule cho các biến còn lại. Tối đa 128 hàng bổ sung và 10.000 lần thử mỗi feature. Khi không thể hoàn tất, đánh dấu incomplete và ngăn tự duyệt SPEC. Cơ chế này bổ sung cho pairwise và các hàng bắt buộc của từng rule.

### Luồng PR

| ARW_ASSURANCE | Hành vi |
|---|---|
| off | Bỏ phép chiếu traceability bổ sung |
| shadow | Mặc định. Lưu chẩn đoán trong validation.json, không yêu cầu thêm model job |
| review | Thêm hướng dẫn kiểm chứng vào reviewer và advisor, hiển thị tóm tắt trong report.md |

`validation.assurance` cho biết quan hệ AC → item → unit → path và chiều ngược lại, checks chưa trả lời, các hotspot cấu trúc và bằng chứng có sẵn trong graph. Một file và một item cùng unit chỉ là ứng viên liên quan. Khi không có SPEC, ý định nghiệp vụ không được tự nâng thành quy tắc đã duyệt. Mặc định chỉ ghi lại đề xuất kiểm tra bổ sung. Khi ARW_ASSURANCE=review và ARW_ASSURANCE_ESCALATE=on, multi-agent có thể chạy thêm tối đa một job vote cho unit có câu trả lời cannot_determine ở nhóm SC, BZ, TX hoặc CC chưa có vote. Cần đặt cả ARW_MAX_CALLS và ARW_MAX_INPUT_TOKENS lớn hơn 0. Job vẫn chịu repair và retry theo trần chung. Giữ lại gap ban đầu ngay cả khi lượt bổ sung không tìm thấy lỗi.

Thay đổi runtime hoặc schema khiến frozen context cũ cần refresh. Không sửa run lịch sử. Dùng checkout có cùng revision để so sánh, không trộn lẫn revision của ứng dụng với phiên bản ARW.

## Đánh giá offline

Từ thư mục gốc, các lệnh sau chỉ đọc dữ liệu và ghi kết quả ra stdout.

```powershell
node scripts/requirement-benchmark.js
node scripts/requirement-benchmark.js --manifest
node scripts/assurance-matrix.js high 1
node scripts/assurance-usage.js <run-dir>
node scripts/assurance-compare.js <before-id> <after-id>
node scripts/advisor-benchmark.js <blind-scores.json>
node scripts/assessment-evidence.js <scope.json> <evidence.json>
```

Bộ fixture ban đầu đo độ chính xác của tập nhãn risk và khả năng giữ lại các gap được chỉ định. Nó chưa đánh giá toàn bộ khả năng hiểu mâu thuẫn, state machine hay correctness của model. Hai nhóm dev và held đều đã được người triển khai nhìn thấy. Cần bổ sung một tập đánh giá độc lập trước khi quyết định rollout.

| Chỉ số fixture | Trước | Sau |
|---|---:|---:|
| Khớp tập risk dev | 17/30 | 30/30 |
| Khớp tập risk held | 13/20 | 20/20 |
| Giữ đúng gap dev | 14/23 | 23/23 |
| Giữ đúng gap held | 10/14 | 14/14 |

Baseline được chạy trên checkout có HEAD `e593934`, tool digest `16699a864c8e860d4d02d8e46b70427369bf9b7851ed829168061156ed69a92f`. Cả hai dùng fixture digest `84916b3ca407a552b3d1f1555a906433eed5432852d0068c82476d67146f426d`. Không suy ra chất lượng Luna từ bảng này.

### Cách đọc usage và giới hạn

- `ARW_TICKET_MAX_CALLS` và `ARW_TICKET_MAX_INPUT_TOKENS` áp dụng cho các stage dùng chung work/receipts.json trong thư mục ticket, kể cả retry và chạy lại. Giá trị 0 tắt giới hạn. Các stage ticket chạy tuần tự. Không mở hai tiến trình ghi cùng ticket.
- PR sử dụng `ARW_MAX_CALLS` và `ARW_MAX_INPUT_TOKENS`. Input prompt là ước lượng. Có thể phát sinh thêm token ở tool hoặc provider.
- `arw eval matrix` nhận thêm `--budget-input-tokens` và `--budget-output-tokens`, số nguyên dương. Kiểm tra giữa các case trong cùng một lần gọi. Một case đang chạy có thể vượt ngưỡng. Nhiều lần chạy matrix có ngân sách riêng. Không dùng giới hạn mềm này như cam kết chi phí cứng.
- Số input đã gồm cached input. Tổng model milliseconds có thể lớn hơn wall time vì các job chồng lấp. Thiếu usage thì công cụ đối soát hiển thị null. Không gán giá tiền khi thiếu đơn giá được xác nhận.
- Kế hoạch A/B xuất danh sách block, mỗi block có một case và hai cells. Dùng đúng mảng cells của block với `eval matrix --case <id>` sau khi chốt trần. Theo dõi phần ngân sách còn lại giữa các block. Không đưa cả file kế hoạch vào `--file`. Với benchmark toàn tập có thể dùng cùng một cặp cells cho tất cả case nhưng phải ghi nhận thứ tự cố định.
- Kiểm tra cùng tool, corpus, config, model, effort, executor, số lượt và tập case. Xem cả log quota và trạng thái chưa hoàn tất. So sánh tự động không thay thế phân xử mù. Exit code 2 của công cụ so sánh yêu cầu đọc lý do trước khi diễn giải. `PAIRED` không phê duyệt rollout.

### Rubric cho advisor

Dữ liệu vào là mảng có id ẩn danh duy nhất, năm điểm nguyên từ 0 đến 2 gồm correctness, preservation, simplicity, fit, verifiability và số input_tokens, output_tokens được phân bổ không trùng lặp. Loại khi correctness hoặc preservation bằng 0. Ngưỡng thử nghiệm cho đề xuất hữu ích là 8/10. Dưới 20 ví dụ báo thiếu mẫu. Số token trên một đề xuất hữu ích tính cả chi phí trường hợp bị loại.

### Evidence bảo mật độc lập

Công cụ chỉ nhận file local và không chạy scanner hay kiểm thử xâm nhập. Scope gồm profile generic hoặc web, revision Git đầy đủ và dữ liệu xác định phạm vi. Chạy với mảng rỗng để lấy scope_digest và danh sách control nội bộ. Các profile này chưa tương đương với chứng nhận ASVS.

Mỗi bản ghi gồm id, scope_digest, revision, control, kind, result, tool, version, report, owner và configuration_digest. Chỉ dùng mã tham chiếu, không truyền secrets hoặc nội dung báo cáo. Kind nhận static, test, assessment hoặc retest. Hai loại cuối cần authorization, retest cần thêm remediation. Result nhận reported_pass, reported_fail, unavailable, failed hoặc not_run. Một kết quả báo đạt chỉ đóng góp PARTIAL. Sai revision hoặc scope sẽ không đóng gap hiện tại. Báo cáo bên ngoài cần được con người xác nhận.

## Điều kiện rollout

Đối chiếu ít nhất một nhóm có SPEC và một nhóm PR-only riêng biệt. Giữ shadow khi chưa phân xử hết findings quan trọng, thiếu usage hoặc chưa kiểm chứng trên repository độc lập. Chưa có bằng chứng rằng các thay đổi này làm tăng recall thực tế hay giảm token trong production.
