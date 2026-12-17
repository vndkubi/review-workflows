# Sửa và kiểm chứng Reviewer trên Appsmith #21720 và #42390

## Phạm vi và đối chứng

Người dùng chọn cả hai PR và yêu cầu chạy lại qua UI. Mỗi PR một lần Start, theo thứ tự #21720, #42390. Giữ gpt-6-luna, effort max, 4 worker, diff-only, 32 lượt và 30 phút mỗi phiên. Không tự ghi quyết định, không publish. Giữ nguyên các run cũ. Phân biệt số file giao, đơn vị hoàn tất, kết quả được chấp nhận và nhận định được người xác nhận.

| Bước | Việc cần làm | Điều kiện kiểm tra |
|---|---|---|
| 1 | Replay offline các draft với context, SHA và validator thật. Ghi lại lỗi trước khi sửa | Đủ hai PR, 13 draft và một phản hồi không có draft. Không sửa thư mục bằng chứng |
| 2 | Phân biệt câu giải thích với ID, chỉ sửa định dạng có thể chứng minh. Giới hạn sửa đúng trường lỗi | Không thay nhận định, quote, chỉ số hay vai trò nguồn. Không gán ID từ tương đồng. Không hợp thức hóa ID sai, thiếu caller hoặc JSON hỏng |
| 3 | Giới hạn từng job, tách giới hạn chung. Dành thời gian để kết thúc và ghi kết quả thiếu | Một job dùng hết lượt vẫn cho job độc lập tiếp tục. Không bỏ qua checks, không cho approve nếu thiếu. Ledger đếm đúng số lần gửi |
| 4 | Đồng bộ tiến độ, chi phí và trạng thái sau khi dừng | Phân biệt đang gọi, đã trả, bị chặn. W3 xếp hàng không kết thúc W1. Hiện lý do và chi phí khi chưa có validation |
| 5 | Replay lại, chạy test hồi quy, mở Chrome kiểm tra hai lượt cũ. Sau đó chạy lại hai PR đã chọn trên UI | Kiểm SHA, scope, model, token và kiểm tra trạng thái cuối qua UI, artifacts, log. Không tự tăng trần, chạy thêm hay thay model |

## Đo chất lượng và chi phí

Đối chiếu lại các packet hợp lệ, ID, nội dung nhận định, nguồn đối chứng và bằng chứng. Thiếu nguồn, phản chứng bị đổi vai trò hay mất nhận định chưa giải thích đều chặn kết luận chất lượng được giữ. Theo dõi số lượt theo loại, token đầu vào, cached, đầu ra, số đơn vị và thời gian thực. Dùng mức token đầu vào của mỗi lượt cũ làm mốc chặn nhận việc mới, có tính cả kết nối và sửa. Lượt đang chạy có thể sử dụng nhiều hơn dự toán. Chi phí tiền chưa xác định. Không coi kết quả từng cặp là chứng minh precision hay recall trên nhiều repo.

```mermaid
flowchart TB
 A[UI chọn một PR và ngân sách] --> B[Runtime kiểm Git và đóng băng]
 B --> C[Worker và validator theo đơn vị]
 C --> D[Ledger, packet, lý do dừng, báo cáo]
 D --> E[UI đối chiếu trạng thái và khóa khi thiếu]
 F[Git, gh, Luna, đồng hồ và khóa cục bộ] --> B
 F --> C
```

Giới hạn trên từng job bảo vệ công việc độc lập nhưng có thể tăng tổng chi phí. Khi thiếu usage hoặc đạt trần thì ngừng nhận việc mới và ghi khoảng trống. Không có transaction với GitHub. Không có SLA p95/p99 từ hai PR. Thay đổi runtime làm context cũ cần refresh cho lượt chạy mới.


## Cấu hình và đường kiểm chứng

- Đối chứng dùng thiết lập mặc định của lần trước. Khi thử trên dashboard tách riêng, bật `ARW_EVIDENCE_REPAIR=targeted`, `ARW_CONTEXT_COMPACTION=compact` và `ARW_EVIDENCE_CONTRACT_CLARITY=2a0`. Giữ MCP như cũ. Đây là thử nghiệm kết hợp, không tách riêng ảnh hưởng của từng tùy chọn. Chưa đổi mặc định toàn hệ thống cho `ARW_EVIDENCE_REPAIR`.
- `node scripts/reviewer-replay.js <thư-mục-phiên-A> <thư-mục-phiên-B>` chỉ đọc. Đối chiếu hash phản hồi gốc với receipt và ghi hash draft đang đọc. Draft đã qua xử lý của lần trước, không có hash lịch sử độc lập cho từng draft. Đếm theo từng phản hồi, kể cả sửa lại cùng một đơn vị. Không cộng hai lần một phát hiện.
- Dùng `node scripts/test.js test/reviewer-reliability.test.js test/reviewer-session.test.js test/web-reviewer.test.js test/web-progress.test.js` rồi `npm test`. Fixture tách riêng trường hợp không lập được kế hoạch với trường hợp một đơn vị lỗi sau khi đã lập kế hoạch. Dùng Chrome để kiểm tra lại nhãn, tiến độ, chi phí, quyền và lỗi console.
- `--input-budget` tương ứng trường Input token budget trên UI. Nếu đặt, thời điểm kiểm tra là ngay trước lượt gửi. Dùng số input đã báo gồm cache, dự toán theo chiều dài prompt và trung bình các lượt đầu đã trả đối với job review mới hoặc đang chạy. Khi không có usage đầu vào thì dừng cấp việc mới. Không đảm bảo giới hạn cứng, nhất là lượt đầu chạy song song. Thời gian tối đa cho model được rút ngắn thêm 45 giây trên phiên từ 3 phút để dành cho xác minh và xuất báo cáo. Phần giám sát vẫn giữ dự phòng 30 giây.
- So sánh bằng SHA head, target, merge-base và danh sách file, đối chiếu số lần gửi trong ledger với receipt và log. Kiểm tra nhận định cũ theo vị trí và nội dung vì cùng ID có thể mang ý nghĩa khác. Khi thiếu bằng chứng về chất lượng, giữ chế độ pilot và không tự chạy lượt bổ sung.

| Lớp | Dữ liệu vào và kết quả | Chi phí và cách xử lý khi thiếu |
|---|---|---|
| Giao diện | Một PR do người dùng nhập, scope và giới hạn → đúng một phiên | Polling cục bộ. Đọc trạng thái cuối từ receipt, chặn duyệt khi không có kết quả hoàn chỉnh |
| Điều phối | Snapshot và nghĩa vụ đã đóng băng → packet, kiểm tra nguồn và tổng hợp | Xét sổ theo số lượt đã cấp. Lỗi cục bộ đi tiếp ở job độc lập. Hết ngân sách thì ghi phần thiếu |
| Trạng thái | Packet, log và ledger → báo cáo, receipt có hash và số liệu | Lưu dự toán và usage tách biệt. Bằng chứng thiếu hoặc thay đổi thì không dùng để duyệt |
| Hạ tầng | gh, Git, worktree và tiến trình model → SHA, thời gian và trạng thái thực thi | Lệ thuộc mạng, quota, I/O và tốc độ trả lời. Giữ giới hạn, lỗi xác minh thì không kết luận sạch |

## Lượt bổ sung sau khi phát hiện C30

Sau cặp phiên đầu và cặp chạy lại, người dùng cho phép thêm đúng một lượt mỗi PR trên UI với cùng ngưỡng mềm. Không thay quyết định ở các phiên cũ. Dùng vùng dữ liệu riêng. Phải kiểm lại head, target, merge-base, scope, danh sách file, kế hoạch, model và effort. Đánh giá chi phí từng PR so với mốc gốc, đồng thời so với cặp gần nhất. Ngưỡng đầu vào #21720 là 21.563.487, #42390 là 4.869.229, gồm cache.

1. Replay trên draft cũ và mới. C30 có cùng call site với C15, khác đích dispatch. Chỉ dùng lại trích dẫn có sẵn khi cùng file, dòng, symbol và đúng một cạnh AST khớp qua kiểu khai báo. Cả hai phải đã kết luận compatible. Chỉ đổi program_id theo ánh xạ duy nhất tới ID đúng vị trí trong contract. Kiểm lại bằng validator gốc. Khi không đủ, giữ nguyên các kết luận và giới hạn trường sửa, không tự đoán.
2. Với ngưỡng input, khi tất cả vị trí đầu là hunt thì dành một vị trí cho đơn vị có trách nhiệm kiểm từng file. Bảo toàn số lượng, vai trò và nghĩa vụ. Bật thêm `ARW_MCP_COMPACTION=both` ở dashboard thử sau khi kiểm thử khôi phục nguyên văn các kết quả cũ. Mọi lượt thay đổi cùng lúc chỉ đo được tác động tổng hợp.
3. Dùng `node scripts/reviewer-compare.js <baseline> <candidate>` để đối chiếu các packet chính đã lưu, xác thực SHA và kiểm tra lại với nguồn đóng băng của từng phiên. Mã thoát 2 nghĩa là HOLD. Danh sách prior giữ cả nhận định không xuất hiện lại. Trùng vị trí là gợi ý đối chiếu cho người đọc. Không chuyển nhận định giữa các lần chạy, không dùng replay cấp quyền duyệt.
4. Không coi số lượng packet, mức tiết kiệm byte hay nhận định mới là bằng chứng duy nhất về chất lượng. Thiếu coverage, không thể ghép lại nhận định trước, mất packet, usage không đủ hoặc tăng input, uncached input hay output đều giữ thử nghiệm ở pilot. Kết luận của người đánh giá độc lập còn cần thiết ngay cả khi tất cả chỉ báo đều thuận lợi.

## Ngưỡng mềm khi còn worker đang chạy

Sau khi cả hai phiên bổ sung đều thiếu tổng hợp, người dùng cấp thêm đúng một lượt UI cho #42390, cùng mốc 4.869.229 input. #21720 dừng ở replay. Giữ cấu hình lượt gần nhất, bật thêm `ARW_JSON_RECOVERY=on` trong môi trường thử nghiệm riêng. Không tự đổi mặc định hoặc chuyển quyết định giữa các phiên.

1. Phát lại phản hồi đầu của các đơn vị chính. Đối chiếu hash đầu ra của mọi packet từng đạt. Mỗi lượt chỉ phát một phản hồi. Bỏ riêng vote, sửa lại, phản biện và tổng hợp khi tính số đơn vị. Kiểm tra riêng phản biện lỗi. Chỉ sửa một dấu ngoặc đóng thừa ở cuối mảng trích dẫn code nếu cấu trúc còn lại hợp lệ. Chỉ mở rộng trích dẫn đóng ngoặc bằng tối đa hai dòng nguyên văn của trích dẫn trigger liền trước trong cùng nhận định, cùng vai trò và cùng file. Giữ nguyên đoạn gốc, chỉ số và thông tin nguồn. Kiểm lại toàn packet.
2. Khi có ngân sách input, đọc bộ đếm tạm của đúng thread Codex mới trong thư mục worker riêng. Giới hạn phần cuối file ở 128 KiB, đọc khi xét cấp việc, mỗi 10 giây và khi thiếu usage cuối. Không dùng số tích lũy của thread tiếp tục. Từng lượt đang chạy lấy giá trị lớn nhất giữa dự toán prompt, trung bình lượt đầu đã trả nếu áp dụng và số quan sát. Khi không có bộ đếm, giữ dự toán cũ. Khi có usage cuối, dùng số chính thức. Không cộng hai lần.
3. Kiểm tra khả năng dừng cấp việc trên mẫu thời gian đã ghi. Phân biệt tác động dự kiến và số tiết kiệm thật. Không hủy lượt đang chạy khi vượt ngưỡng mềm. Nếu thiếu usage cuối, giữ cảnh báo và chặn cấp thêm việc. Vẫn cần tổng hợp, phản biện, đối chiếu từng lỗi cũ và đo chi phí trước khi đề xuất mở rộng.

## Kiểm tra chi phí sau lượt UI cuối của #42390

Ở phiên này, preflight và hai việc T1, V0 dùng 4.852.985 trên 4.869.229 input. Năm việc chính còn lại dùng 1.203.166. Ngay trước khi cộng vote và phản biện, tổng đã cao hơn mốc 1.186.922. Hai việc lớn có cùng danh sách 149 cạnh Java trong prompt. Đo riêng phần lặp này bằng replay offline, giữ nguyên effort và mọi nghĩa vụ.

1. Chỉ áp dụng cho Reviewer khi cấu hình đóng băng có `ARW_CONTEXT_COMPACTION=compact`. Trong [context-compaction.js](../src/lib/context-compaction.js), gom các cạnh liên tiếp cùng nguồn, loại và độ tin cậy. Giữ thứ tự và đích lặp. Mỗi nhóm dùng chỉ số cục bộ để tra đủ danh sách đích. Luôn dùng cách cũ nếu giải nén không khôi phục từng byte hoặc kích thước không giảm. Chi phí thời gian và bộ nhớ tuyến tính theo kích thước phần cạnh. Chưa đo p95/p99.
2. [Kiểm tra tích hợp](../test/arw-v2-grounder-graph-mcp.test.js) phải bảo toàn phần còn lại của prompt, cấu hình mặc định và ngữ cảnh ngoài Reviewer. So riêng mô phỏng bật cho cả mẫu với cấu hình thật của từng phiên. Đếm mỗi prompt một lần, không lấy mức giảm này trừ trực tiếp khỏi usage.
3. Giữ ở pilot. Khôi phục dữ liệu và giữ hash đầu ra cũ chỉ kiểm được tính toàn vẹn. Model có thể bỏ qua một đích khi đọc chỉ số. Chỉ đánh giá thay đổi hành vi bằng lượt có cùng scope và điều kiện đã được người dùng cấp. Đòi hỏi đối chiếu từng nhận định cũ, caller, file, phản biện và tổng hợp trước khi quyết định. Không tự chạy tiếp hoặc nâng ngưỡng.

## Phản hồi đầu còn bị loại của #21720

Dữ liệu từ ba phiên đã lưu cho thấy một lượt sửa phải lặp lại đúng trích dẫn đã có và một lượt khác không khôi phục được hai nhận định. Kiểm tra offline từng trường hợp bằng phản hồi thô có hash. Chỉ mô phỏng một lần trả lời cho mỗi đơn vị chính đã bắt đầu. Nếu không có phản hồi khi hết giờ, ghi thiếu dữ liệu, không lấy nội dung từ phiên khác.

| Điều kiện | Thay đổi cho phép | Phải từ chối khi |
|---|---|---|
| Reviewer kỹ thuật, lượt đầu, không có đầu vào chấm yêu cầu hay item giao cho đơn vị | Điền `items: []` khi thiếu. Ghi đường dẫn trường vào receipt | Có mục yêu cầu, giá trị khai báo sai hoặc tham chiếu ngoài phạm vi |
| Một lỗi đường dẫn trong verification | Sao lại đường dẫn từ đúng một trích dẫn trong cùng finding. Các dòng nguồn phải khớp từng ký tự | Khác revision, repo, vị trí, nội dung, có nhiều nguồn hoặc đường dẫn lỗi không phải do lặp một đoạn thư mục |
| Cặp trích dẫn code giống hệt trong finding và verification có cùng lỗi phân cách | Khi bật JSON recovery, bỏ đúng hai dấu đóng thừa, giữ các byte khác. Kiểm toàn packet | Hai đối tượng khác nhau, khác finding, có khóa trùng, trộn với lỗi cuối JSON hoặc thêm nội dung |
| Shadow | Kiểm trên bản riêng, giữ nguyên luồng sửa của phản hồi gốc | Không nhận packet, tạo quyền duyệt hay tính lượt tránh được từ dự báo shadow |

Kiểm [điều kiện sửa và loại trừ](../test/reviewer-input.test.js) và [khả năng cô lập của shadow](../test/reviewer-shadow.test.js). Phải đối chiếu cả hash của lần đầu đã đạt và nội dung lần sửa đã đạt sau đó. Giữ riêng số liệu so với lần đầu và so với kết quả cuối. Mỗi thay đổi trong runtime đòi hỏi context mới. Không dùng kết quả replay để thay đổi trạng thái lịch sử.
