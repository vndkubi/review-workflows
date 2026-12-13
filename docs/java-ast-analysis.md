# Phân tích ngữ nghĩa Java trong ARW

Review Java mặc định dùng `ARW_JAVA_ANALYSIS_LEVEL=diff` và
`ARW_JAVA_SEMANTIC_CONTEXT=on`. Các pilot cũ vẫn ghim `legacy` và `off`
để giữ nguyên điều kiện so sánh. Chưa có kết quả holdout xác nhận mức tăng recall.

## Chạy ngoại tuyến

Dùng Node và JDK có javac từ 11 trở lên. Chọn JDK đọc được cú pháp của cả hai revision.
Các snapshot dùng cho benchmark chỉ có file Java thay đổi, do đó không tự suy ra
được phiên bản JDK từ Maven hoặc Gradle của dự án. Đặt `ARW_JAVA_HOME` khi cần.

```powershell
node scripts/java-ast-benchmark.js fixtures
node scripts/java-ast-benchmark.js corpus --split development --levels legacy,symbols,aliases,effects,flow,control,diff
node scripts/java-ast-benchmark.js compare --baseline legacy --candidate diff --warm --repeat 2
```

Lệnh đầu chạy fixture độc lập. Hai lệnh sau đọc các case có `java_eval.verified=true`
trong `<ARW_EVAL_DIR>/corpus/cases`. Thư mục gốc mặc định là `evals/java-study`.
Mỗi case cần checkout cục bộ, base là tổ tiên của head và hai SHA đầy đủ.
Báo cáo JSON và Markdown mới nằm ở `ast-benchmarks/` dưới cùng thư mục gốc.
Không thêm các báo cáo, source hoặc nhãn riêng vào Git.

Benchmark đọc blob bằng Git rồi giải nén từng snapshot vào thư mục tạm.
Không tải dependency, chạy build, khởi động ứng dụng hay gọi model.
`--warm` tạo index Git tạm để đo cả hai lần và kiểm tra graph giống nhau.
Chỉ số thời gian bao gồm javac và xử lý graph. Với diff, cộng thời gian
phân tích hai revision tuần tự. Không tính đây là thời gian review toàn trình.
`--repeat` đảo thứ tự cấu hình ở lượt chẵn. Chỉ xuất p95 khi có ít nhất 20
quan sát hợp lệ ở mỗi mức. Khi chạy để quyết định hiệu năng, giữ máy rảnh
và ghi lại tải nền. Peak RSS của Node là đỉnh tích lũy của tiến trình.
Bộ nhớ cực đại riêng của javac chưa đo được và được ghi là null.

`overlap_only` chỉ so sánh vị trí với nhãn có path và lines. Nó không chứng minh
đường gọi khả thi hay reviewer tìm được lỗi. Số lượng gap đếm các thông báo
khác nhau, có thể nhỏ hơn số call chưa resolve. Các số 0 về fact ở legacy
nghĩa là chưa trích xuất loại dữ liệu mới.

## Cấu hình

Ví dụ giới hạn phân tích ở mức alias và tắt bằng chứng ngữ nghĩa trong prompt.

```powershell
$env:ARW_JAVA_CAPABILITIES = 'on'
$env:ARW_JAVA_ANALYSIS_LEVEL = 'aliases'
$env:ARW_JAVA_SEMANTIC_CONTEXT = 'off'
```

| Mức tích lũy | Nội dung chính |
|---|---|
| legacy | Indexer và các kiểm tra có sẵn |
| symbols | Owner, chữ ký, receiver, hằng số nguyên nhỏ và boolean |
| aliases | Allocation, alias cục bộ, đọc, ghi, mutation |
| effects | Tóm tắt tác động lên tham số, exception, return, callback và API đã biết |
| flow | Liên kết đối số, caller, return và chuyển tiếp tham chiếu đơn giản |
| control | Cạnh điều khiển trong method, nhánh và một số guard thoát sớm |
| diff | So sánh facts giữa base và head đã ghim |

Khi dùng mức phân tích khác `diff`, để chuyển bằng chứng tới review unit, cần
`ARW_JAVA_SEMANTIC_GRAPH=on`, `ARW_JAVA_BUSINESS_CHECKS=on` và
`ARW_JAVA_SEMANTIC_CONTEXT=on`. Khi context tắt, dữ liệu phân tích mới nằm trong
`static.json` tại `java_evidence.semantic`. Khoảng trống phân tích vẫn được ghi nhận.
Không có thay đổi trong schema review packet, cơ chế duyệt hay số job bắt buộc.

Để quay lại index javac ban đầu, đặt `ARW_JAVA_CAPABILITIES=off` và bỏ các
ghi đè phụ thuộc. Khi chỉ chọn `legacy`, các kiểm tra nghiệp vụ vẫn bật nhưng
semantic context mặc định tắt. Tạo lại context
đã đóng băng khi tool digest thay đổi. Không sửa artifact lịch sử.
Phiên bản runtime, JDK, scope file và analysis level tham gia cache key.
Khi có classpath ngoài, chế độ nâng cao bỏ qua cache để tránh sử dụng nhầm
dependency đã thay đổi nội dung. Khi cache hỏng, runtime phân tích lại.

## Đọc bằng chứng

```text
Git base/head → javac → facts và cạnh → chọn bằng chứng theo diff
                                       ↓
                         review unit → validator → báo cáo
```

`RESOLVED` chỉ xác nhận quan hệ tĩnh. Dispatch, lịch chạy, hậu quả, hành vi
transaction và ý định nghiệp vụ cần kiểm chứng riêng. `CANDIDATE` là giả thuyết,
`AMBIGUOUS` có nhiều cách giải thích và `UNRESOLVED` thiếu thông tin.
`execution=UNKNOWN` được giữ cho các facts tĩnh. Không báo lỗi từ tên method.

Phạm vi gồm alias cục bộ, truyền mutation qua method có chữ ký duy nhất và
return tham số trực tiếp. Việc hợp nhất các nhánh còn bảo thủ. Phân tích không
bao phủ toàn bộ heap, reflection, generic dispatch, lambda lồng nhau hay mọi
đường thoát bất thường. CFG là mô hình cấu trúc gần đúng, chưa đủ để chứng minh
một guard chi phối mọi đường thực thi. Dòng đọc phía sau chỉ cho biết thứ tự
trong source. Không diễn giải thành quan hệ happens-before.

Semantic diff ghép method theo file, rename Git và chữ ký. So sánh theo loại
fact và thứ tự xuất hiện. Khi thêm một thao tác ở đầu chuỗi có thể có nhiều
ứng viên cho cùng thay đổi. Chuỗi ký tự không được tuần tự hóa vào IR.
Các thay đổi chỉ khác nội dung chuỗi có thể bị bỏ sót. Không suy ra hai
phiên bản tương đương từ danh sách thay đổi rỗng. Thiếu base, đầu vào dirty,
lỗi parse hoặc JDK không tương thích cần được điều tra trong gaps.

## Điều kiện thử Luna

1. Fixture và full suite đạt. Kiểm tra lại cả trường hợp âm và thiếu dependency.
2. Trên development, xác nhận thủ công ít nhất một đường bằng chứng hữu ích mới
   hoặc một binding sai được loại bỏ. Không đánh đồng số lượng facts với chất lượng.
3. Chạy cặp cùng tool digest và input khi có ngân sách. Chỉ thay một biến mỗi cặp.
   Giữ gpt-6-luna, effort max và cùng workers. Dừng khi input tăng quá 15%,
   wall p95 tăng quá 20% với đủ mẫu, mất lỗi nghiêm trọng hoặc giảm precision.
4. Phân xử độc lập trước khi kết luận. Chỉ khẳng định hiệu quả sau khi có holdout
   khác repository, đủ clean controls và kết quả lặp lại. Xem thêm
   [quy trình đánh giá Java](java-execution-review.md).
