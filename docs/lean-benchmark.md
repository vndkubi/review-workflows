# Benchmark offline cho Lean Review

Chạy từ thư mục gốc ARW với các scorecard Java local đã hoàn tất. Mặc định chọn hai run pilot E3/E3plus và hai run H01v1 A/B. Có thể chỉ định --root và --runs id1,id2. Chỉ sử dụng checkout tin cậy.

~~~powershell
node scripts/lean-benchmark.js
~~~

Lệnh trên chỉ đo byte và đọc lịch sử. Để đo token ước tính, cài một lần vào thư mục riêng khi có mạng hoặc dùng npm cache. Khi đã có dependency, benchmark chạy offline. Đổi đường dẫn repo-root thành thư mục cha của các clone đã khai báo trong cases.

~~~powershell
$lab = Join-Path $env:TEMP 'arw-lean-tools'
npm install --prefix $lab --ignore-scripts --no-audit --no-fund js-tiktoken@1.0.21
$env:NODE_PATH = Join-Path $lab 'node_modules'
node scripts/lean-benchmark.js --tokens --repo-root ..\arw-real-repos
~~~

~~~text
1. Đầu vào     scorecard + context + receipts + events + packet
2. Xử lý       đối soát → timeline → đóng góp và trùng lặp → thử định dạng
3. Dữ liệu     evals/lean-review/<lần chạy>/{manifest,profiles,experiments}.json và report.md
4. Kiểm chứng  hash + giải mã + git local + kiểm tra trích dẫn → quyết định offline
~~~

Mỗi lần tạo thư mục mới bên cạnh thư mục study. Giữ kết quả local vì có định danh repo, case và job. Không chạy lệnh shell ghi trong log. Không gọi model, thay đổi cấu hình review hay ghi lại scorecard. Digest mô tả đầu vào đã đọc, không chứng thực nguồn gốc log.

## Cách đọc

1. Trong profiles, so tổng token và số cuộc gọi với scorecard. Theo src/lib/eval.js, cost.elapsed_ms chỉ gồm phần sau lập kế hoạch. Mỗi khoảng thời gian được ước lượng từ at trừ elapsed_ms. Hợp các khoảng loại thời gian song song. Phần còn lại của wall_ms có thể gồm chuẩn bị, chờ và ghi dữ liệu. Rút ngắn job lâu nhất 10/20/30% với giờ bắt đầu job khác cố định chỉ là mô phỏng độ nhạy của hợp khoảng. Không dự báo được thời gian hoàn tất.
2. Dùng findingStage của eval-yield để nhóm finding khớp theo nhãn và root trong từng case. Một root riêng nghĩa là chỉ một bước trực tiếp khớp. Bước vote có thể phụ thuộc T1. Không dùng phép đếm này để bỏ bước. Dòng đọc trùng tính trên revision, đường dẫn, số dòng và nội dung của read_lines. Mỗi dòng lặp lại trong cùng job tính vào within, lần đầu tại job khác tính vào cross. Jaccard symbol chỉ phản ánh tham số truy vấn. Không suy ra độ phủ phương thức hay khả năng chia sẻ context giữa worker.
3. Trong experiments, hai định dạng chỉ xử lý text grep sau giới hạn sẵn có. dictionary thay tên file bằng chỉ số, grouped ghi tên file khi đổi file. Giữ nguyên nếu không phân tích được toàn bộ hoặc byte không giảm. Kiểm tra khôi phục nguyên văn. Đếm riêng mỗi text, bỏ qua envelope, hướng dẫn giải mã, prompt và cache. Hai encoding chỉ là proxy. once, two_groups và retained giả sử nội dung được tính một lần, tối đa hai nhóm hoặc đến hết job. Các nhóm MCP bắt đầu liên tiếp không xác định lượt suy luận thật.
4. Đo sau 20 lượt làm nóng và 100 lượt đảo thứ tự có seed. Với repo-root, gọi handler git cho tối đa sáu grep đầu mỗi case duy nhất, ba lần mỗi grep. So text với log và kiểm tra quote bằng eval-measure. Thời gian ứng viên bằng thời gian handler gốc cộng thời gian định dạng trên cùng kết quả. Lần đầu có thể đã có cache. p95/p99 mẫu nhỏ không phải SLA. Đọc tuần tự JSONL nhưng giữ text MCP và cache token trong RAM. Chia nhỏ theo run nếu thiếu bộ nhớ.

## Quy tắc quyết định thử nghiệm

- Chia nhóm theo hash tool và corpus. Thiếu một encoding, mẫu dưới bốn repo, thiếu kiểm tra git, lệch text, trích dẫn sai hoặc chưa xác minh, lỗi đối soát dẫn đến INCONCLUSIVE hoặc dừng với lỗi.
- OFFLINE_CANDIDATE đòi hỏi mỗi encoding giảm ít nhất 35% token grep và 10% token text MCP trên toàn nhóm và ít nhất 75% repo. p95 định dạng tối đa 2 ms, p95 handler cộng định dạng tăng tối đa 5% ở cả lần đầu và lần lặp. Nếu đủ dữ liệu nhưng trượt ngưỡng thì NO_GO. Đây là ngưỡng sàng lọc đề xuất.
- Không tự động chuyển sang Luna. Chỉ đánh giá chất lượng bằng thử nghiệm ghép cặp cùng SHA, model và effort, có case sạch, chấm mù finding chưa có nhãn, kiểm tra lỗi bị mất, root, precision, gap, repair, token thực và wall. Giới hạn thử đầu tiên ở hai PR × hai cấu hình và báo kết quả trước khi mở rộng. Hai PR chỉ phát hiện tín hiệu, chưa đủ chứng minh không giảm chất lượng.

## Phân tích riêng T1

Dùng cùng NODE_PATH như trên rồi chạy `node scripts/t1-audit.js`. Có thể truyền đường dẫn thư mục runs của study làm đối số đầu tiên. Script yêu cầu đúng một scorecard cho từng hậu tố E3, E3plus, h01v1-target-A và h01v1-target-B. Mỗi lần chạy tạo report.md và audit.json riêng.

- Chỉ tính packets/technical/T1.json bao gồm lần chạy tiếp và lần sửa. Tách bộ nhớ mỗi attempt. Đọc trùng đòi hỏi cùng file, revision, số dòng và nội dung. Giữ nguyên phản hồi không phân tích được.
- P1 dùng impact.changed từ static.json khớp SHA. Thử giữ khoảng thay đổi duy nhất nằm trọn trong lượt đọc head từ 100 dòng và 5 dòng mỗi phía. Khoảng này có thể khác ranh giới method. So vị trí trích dẫn sau khi chọn vùng. Thiếu vị trí trong read_lines có thể do evidence đến từ tool khác.
- P2 mô phỏng thay các dòng đã đọc bằng tham chiếu đến lần đọc trước trong cùng attempt. Chưa tính chi phí đánh số phản hồi hoặc truy xuất lại. Mỗi phương án chạy độc lập. So sánh cả kịch bản bỏ hẳn các phản hồi rộng và bỏ dòng lặp không tốn phí tham chiếu để ước lượng giới hạn.
- Dừng nếu mức giảm text MCP dưới 25%. Mức giảm input mô phỏng 15% là điều kiện bổ sung. Ngay cả khi vượt cả hai, vẫn cần đo kiểm tra bắt buộc, evidence, overhead, chất lượng và thời gian thực. p95 local dùng 10 vòng làm nóng và 50 vòng đo hai phép biến đổi cùng nhau theo attempt có MCP.
