# Reviewer từ lúc chọn PR đến quyết định của người đọc

Ngày 17/12/2026 · So với `9af4769` trên main · Windows, Node v22.23.4, Git 2.54.0.windows.1

**Kết luận.** Có thể thử thủ công trong **New review → Reviewer mode (pilot)**. Giữ nguyên việc người dùng chọn một PR và bấm Start. Mọi quyết định ở đây chỉ lưu trên máy. Bản thử đã chặn ghi đè từ tab cũ và tách báo cáo chưa kiểm đủ khỏi kết quả không có finding. Chưa đủ dữ liệu để bật mặc định hoặc kết luận AI bắt lỗi tốt hơn.

[Kế hoạch và hướng dẫn sử dụng](reviewer-implementation.md) · [Tiêu chí kiểm chứng trên PR thật](reviewer-reliability-plan.md)

## Bước 1 · Đối chứng trước và sau

Hãy hình dung reviewer đọc bản A rồi ký ở cuối trang. Nếu người khác thay bằng bản B, chữ ký cũ không còn đúng chỗ. Runtime nay gửi kèm mã phiên bản khi mở báo cáo và so lại dưới khóa lúc ghi. Mã này bao gồm cả quyết định đã lưu nên hai tab cùng mở A cũng không được tự ghi đè nhau.

**Chỉ ký đúng bản đã đọc.**

Kiểm thử ở mức hàm với [runs.js](../src/lib/runs.js) và [reviewer-summary.js](../src/lib/reviewer-summary.js). Nạp bản cũ từ `git show 9af4769:src/lib/...` và bản đang làm việc với cùng các helper. Mỗi lần tạo thư mục tạm riêng, run có validation hash, trạng thái EXECUTED_PASS và hai revision A/B giả lập. Đổi đúng một điều kiện giữa đọc và ghi. So lại file gate và kết quả trả về. Dưới đây là **số lần đạt kỳ vọng** trên 20 lần lặp cùng thứ tự thao tác cho mỗi tình huống.

| Điều kiện để đạt | Trước | Sau |
|---|---:|---:|
| Xem A, duyệt A thành công và còn hiệu lực | 20/20 | 20/20 |
| Xem A, đã chuyển B, chặn Approve | 0/20 | 20/20 |
| Xem A, đã chuyển B, chặn Reject | 0/20 | 20/20 |
| Hai quyết định trái nhau từ cùng phiên bản, giữ quyết định đầu | 0/20 | 20/20 |
| Report đổi nhưng pointer giữ nguyên, chặn ghi | 0/20 | 20/20 |
| Thiếu phiên bản đã xem, chặn ghi | 0/20 | 20/20 |
| Gửi lại cùng request sau mất phản hồi, trả bản cũ và giữ nguyên file | 0/20 | 20/20 |
| Dùng lại request ID với nội dung khác, chặn ghi | 0/20 | 20/20 |
| **Tổng** | **20/160** | **160/160** |

Độ tin cậy cao cho các thứ tự thao tác trên. Đây là 8 kịch bản cố định với 20 lần lặp, không phải 160 PR độc lập, tỷ lệ lỗi thực tế hay số liệu precision/recall. Hai test A→B ban đầu thất bại vì hàm không từ chối ghi. [Các test hồi quy](../test/gate-invalid.test.js) giữ lại tình huống này. Phép đo riêng với cùng head nhưng base đã biết khác nhau cho thấy `matchesRevision` trước trả true, sau trả false. Không suy ra đã từng có người duyệt nhầm PR thật.

## Bước 2 · Phần đã triển khai

| Backlog | Trước | Sau | Bằng chứng và giới hạn |
|---|---|---|---|
| 001–002 · AT01–03 | Lúc ghi có thể lấy pointer mới | Đọc và ghi dùng cùng version, khóa chung, request ID cho retry | Bảng trên và hai tab Chrome. CLI ghi REVIEW cũng cần `--expected` cho profile cũ |
| 003 · AT04–09 | Head không đủ để nhận ra mọi thay đổi ở nhánh đích | [Snapshot](../src/lib/reviewer-snapshot.js) so head và target từ gh với Git, yêu cầu một merge-base, kiểm lại trạng thái PR lúc mở và quyết định | Git thật, gh giả. Chặn khi target lệch, PR draft, hai merge-base hoặc lịch sử shallow. Cả 4 tình huống không gọi executor |
| 004 · AT10–13 | Có thể suy ticket từ PR | Chỉ dùng diff hoặc SPEC đã duyệt gắn đúng nguồn. Không tự tạo ticket hay tự hạ phạm vi | [Test SPEC](../test/web.test.js) xác nhận đúng PR, chặn khác owner và spec.md bị sửa. Chưa đo khả năng hiểu SPEC của Luna |
| 005 · AT14–16 | File bị lọc trước khi review có thể mất khỏi phạm vi đối chiếu | Lập danh sách trước lọc, ghi rõ file xóa, binary, rename, job và check thiếu. Kết quả thiếu bằng chứng là partial | [Test runtime](../test/reviewer-session.test.js) kiểm cả synthesis. Đây là đối soát nghĩa vụ, chưa xác nhận từng nhận định đúng về nghiệp vụ |
| 006 · AT20–21, 24–25 | Không có chủ sở hữu xuyên suốt từ trước prepare cho từng lượt | [Khóa PR](../src/lib/review-owner.js), khóa checkout, refs, worktree detached và thư mục riêng từng lượt | Process thứ hai bị chặn. Index và thay đổi chưa stage trong clone dev được giữ nguyên. Không tự xóa khóa mồ côi |
| 007 · AT17–19 | Giới hạn riêng lẻ chưa cho biết tổng lượt được gọi | [Tiến trình giám sát](../src/lib/reviewer-session.js) giữ hạn giờ, ghi ledger trước khi gọi, quản lý cancel và retry | Kiểm giới hạn 1 call, tối đa 2 lần mỗi job và tiến trình treo. Chưa cam kết trần tiền hay token |
| 008 · AT22–27, 30–32 | Trạng thái batch và báo cáo có thể được đọc tách rời | [Đọc lại bằng chứng](../src/lib/reviewer-proof.js) trước khi chốt result, so lại lúc quyết định. Không publish, tự chạy lại hay tự duyệt trong profile này | [API](../test/web-reviewer.test.js), CLI và Chrome. Mất receipt, report đổi hoặc mất kết nối không cho duyệt. Lịch sử thiếu hash chỉ đọc |
| 009 · AT26–29 | Chưa có cặp đối chứng độc lập | [Công cụ đo offline](../scripts/reviewer-pilot.js) kiểm dữ liệu và tính riêng diff-only, approved-spec | [Test cách tính](../test/reviewer-pilot.test.js) dùng dữ liệu tổng hợp. **G5 giữ lại, chưa chạy pilot chất lượng** |

## Bước 3 · Kiểm tra từ đầu đến cuối

Dùng repo Git tạm, PR mẫu `acme/shop#7`, [gh giả](../test/fixtures/reviewer-github.js) và [executor theo kịch bản](../test/fixtures/reviewer-executor.js). Không gọi model thật, không ghi GitHub, không dùng thư mục run thật làm đích ghi.

| Kịch bản | Dữ liệu đo được | Ý nghĩa |
|---|---|---|
| Thay đổi một file, đầy đủ bằng chứng theo fixture | 1/1 file, 0 bỏ qua, 4 lượt gọi giả lập trên Chrome, completed, zero_findings | Có đường thành công. Con số 4 không phải dự báo chi phí thật |
| Không có diff | no_changes, 0 lượt gọi | Không gán sạch cho PR rỗng |
| Thiếu kết luận cho check | partial, undetermined, Approve bị chặn, Reject local được phép khi report còn hợp lệ | Không biến thiếu dữ liệu thành kết luận sạch |
| SPEC đã duyệt, planner giả bỏ hết mục nghiệp vụ | Từ chối kế hoạch 2 lần, NO_PROGRESS, không tạo context | Đúng hành vi khi người lập kế hoạch bỏ sót yêu cầu |
| SPEC đã duyệt, có unit nghiệp vụ và giới hạn 1 lượt | 4 unit được đóng băng, có reviewer-snapshot, review-items và spec. Sau đó partial vì BUDGET_EXHAUSTED | Đã kiểm đường truyền đầu vào. Chưa chạy trọn lượt SPEC với Luna |
| Giới hạn 1 lượt | 1 lượt, BUDGET_EXHAUSTED | Không vượt hạn khi có nhiều job |
| Executor cố ý treo, đặt 1 phút | 30,79 giây đến DEADLINE trong một phép thử, 1 lượt đã giữ chỗ, khóa được nhả | 30 giây cuối dành cho kết thúc và đọc lại. Đây là một lần đo, không phải SLA |
| Gửi lại Start cùng ID và nội dung | 2 lần gửi, 1 job trong hàng đợi thử | Không tạo thêm job. Batch và request đổi nội dung bị từ chối |
| 2 tab Chrome cùng phiên bản | Approve lưu được, Reject ở tab cũ nhận 409, mở lại thấy approved và 0 verification issues | Kiểm cả HTTP, gate trên đĩa và trạng thái hiển thị sau tải lại |
| Đọc lịch sử trên bản sao context `f6f53d7` | EXECUTED_PASS, 4 finding, 4 có quote trong phản hồi | Kiểm khả năng đọc lịch sử. Không chấm lại độ đúng của finding |
| Màn hình hẹp | scrollWidth 390 px trên viewport 390 px, tab chính không có lỗi console hay request lỗi | Phản hồi 409 là tình huống chủ động ở tab thứ hai |

## Bước 4 · Phạm vi triển khai và quyết định phát hành

Chạy `node scripts/reviewer-pilot.js` trên bộ eval cục bộ cho **50 case, 5 repo, 15 case đánh dấu clean**. Không có case với trường ticket hoặc spec ở cấp gốc, không có `expected[].root_cause_id`. Việc đếm trường chưa chứng minh các case còn lại đều thuộc diff-only. Pilot theo cặp có nhãn độc lập là **NOT_RUN**.

Giữ chế độ thử do người chủ động bật. Bước 6 có số liệu về token và thời gian của hai PR. Chưa đo độc lập độ chính xác, tiền, thời gian người đọc, p95/p99 hoặc mức dùng RAM và đĩa. Chưa thử mất điện, reboot, PID tái sử dụng, đầy đĩa ở từng lần ghi hoặc lỗi ở mọi điểm đổi tên file. Các mã AT là truy vết đến họ tình huống, không phải xác nhận đã chạy hết mọi biến thể. AT33–34 nằm ngoài MVP.

Chi phí vận hành tăng ở phần giữ worktree và lịch sử, đọc và băm file, gọi gh khi mở và khi quyết định. GitHub có thể đổi ngay sau lần xác minh cuối. Khi không xác minh được, giữ trạng thái chỉ đọc, kiểm tra log và để người dùng quyết định có khởi chạy lại hay không. **Thay đổi src/lib và src/cli làm context cũ cần refresh** nếu muốn tiếp tục với runtime mới. Không sửa lịch sử để làm cho nó hợp lệ.

## Bước 5 · Kiểm tra hồi quy trước khi chạy trên PR thật

| Kiểm tra | Kết quả |
|---|---|
| `node scripts/test.js test/gate-invalid.test.js test/web-perf.test.js test/web-reviewer.test.js` | 20 đạt, 0 lỗi |
| `npm test` lần cuối | 1.680 test trong 503,51 giây. 1.679 đạt, 0 lỗi, 0 bị hủy, bỏ qua 1 do chưa cài Ruff |
| `node --check` | 29/29 file JS trong phạm vi thay đổi hợp lệ |
| `git diff --check` | Không báo lỗi. Đã kiểm thêm 19 liên kết tương đối trong hai tài liệu |
| `node src/cli/arw.js --help` | Có `review --reviewer` và `gate ... --expected` |

Lần chạy toàn bộ đầu tiên phát hiện dashboard đọc một packet 3 lần khi mở lịch sử thiếu hash. Đã bỏ việc tính version cho dữ liệu chỉ đọc. Test trong [web-perf.test.js](../test/web-perf.test.js) kiểm lại mức 1 lần đọc ở trường hợp này. Đây là so sánh giữa hai lần triển khai thử, không phải tăng tốc 3 lần so với main.

## Bước 6 · Replay và kiểm chứng hai PR trên dashboard

Ngày 17/12/2026. Phát lại phản hồi đầu của bảy phiên bằng driver và validator, mỗi lượt chỉ trả về phản hồi thô đã khớp hash. Trong 43 lượt chính có 2 timeout thiếu phản hồi. Trên 41 phản hồi còn lại, bản mới giữ đúng SHA-256 của 31/31 đầu ra đạt ngay lần đầu, nâng tổng số đạt từ 36 ở lần replay trước lên 39. Hai phản hồi thiếu bằng chứng vẫn bị loại. Không chuyển kết quả giữa các phiên.

Chrome gửi một yêu cầu cho mỗi PR trong cặp cuối. Giữ cùng head, target, merge base, manifest, đơn vị và nghĩa vụ theo từng PR. Dùng gpt-6-luna, effort max, tiếng Việt, diff-only, 4 worker, tối đa 32 lượt gọi và 30 phút mỗi PR. Cặp cuối bỏ ngưỡng input. Các cờ thử nghiệm gồm `ARW_JSON_RECOVERY=on`, `ARW_CONTEXT_COMPACTION=compact`, `ARW_EVIDENCE_REPAIR=targeted`, `ARW_EVIDENCE_CONTRACT_CLARITY=2a0` và `ARW_MCP_COMPACTION=both`. Những thay đổi đồng thời không cho phép quy kết kết quả cho riêng một cờ.

| appsmithorg/appsmith | Packet chính đạt | File reviewed | Lượt gọi có usage / tổng | Input gồm cache | Thời gian chạy |
|---|---:|---:|---:|---:|---:|
| #21720 gốc | 2/16 | 0/233 | 8/8 | 21.563.487 | 24m28s |
| #21720 cuối | 10/16 | 0/233 | 11/15 | ≥26.304.472 | 28m49s |
| #42390 gốc | 4/7 | 3/16 | 8/8 | 4.869.229 | 16m30s |
| #42390 cuối | 7/7 | 16/16 | 13/14 | ≥4.427.345 | 19m18s |

- **#21720** dừng vì DEADLINE. Mười packet tìm lỗi theo chủ đề đã đạt. Một finding có thể điền danh sách item trống từ context. Bốn việc kiểm file hết giờ, hai việc chưa bắt đầu, thiếu tổng hợp. UI hiện 7 mục sau gộp và khóa Approve. Ba nhận định gốc về mobile, preview và resize chưa lặp lại dù vị trí mã còn tồn tại.
- **#42390** đạt EXECUTED_PASS, hoàn thành tổng hợp sau một lần tiếp tục khi worker không trả dữ liệu trong 180 giây. T1 dùng lại trích dẫn C15 cho C30 tại cùng vị trí gọi. Phản biện giữ nhận định MySQL P3. Còn một nhận định Snowflake P4. Một số nhận định từ các lần thử trung gian, gồm Databricks và PostgreSQL, chưa lặp lại. Người đọc còn phải quyết định.
- Trước cặp cuối có một lượt #42390 dùng ngưỡng mềm cũ và diễn giải tiếng Anh. Phiên đó thiếu usage, thiếu tổng hợp và còn một nghĩa vụ chưa xác định. Không dùng lượt này làm kết quả của cấu hình tiếng Việt. Mục #21720 chờ với ngưỡng cũ được hủy trước khi chạy.
- Kiểm tra 16 mục của mỗi phiên trên Chrome và chiều rộng 390 px. Không phê duyệt hay đăng nhận xét. [Công cụ đối chiếu](../scripts/reviewer-compare.js) giữ lại cả nhận định không lặp lại. Nó cũng báo chi phí cao hơn mốc cũ nếu có. Các ngưỡng so sánh này không giới hạn việc chạy cặp cuối.

**HOLD khi xét bật mặc định.** Một phiên hoàn thành kiểm tra kỹ thuật. Chưa đủ bằng chứng cho kết luận giữ nguyên chất lượng review trên cả hai PR. Usage còn thiếu ở cả hai phiên nên chưa kết luận tiết kiệm token.
