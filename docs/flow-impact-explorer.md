# Flow, Impact và Code Explorer

Dùng **Flow** để lần theo một đường gọi từ điểm vào đến method đã sửa. Dùng **Impact** để tìm caller cần kiểm tra nếu method thay đổi. Một lời gọi có thể bỏ qua giá trị trả về nhưng vẫn phụ thuộc vào ghi dữ liệu, ngoại lệ hoặc sự kiện.

Ví dụ, một API gọi `fee(n)` hoặc `negative(n)` theo dấu của n. Hai nhánh có chung điểm vào. Nếu nối đuôi hai nhánh, ta sẽ suy ra nhầm rằng `fee` gọi `negative`. Graph v4 lưu từng đường riêng trong `paths`. Trường `chain` giữ một đường đại diện cho trình đọc cũ.

**Có cạnh gọi chưa chứng minh có thay đổi hành vi.**

## Thao tác trên dashboard

1. Khởi động dashboard bằng `npm start`. Vào **Explorer** và chọn PR đã đóng băng hoặc **Repository at SHA**.
2. Với PR v4, dùng **Explore frozen PR** ở Flow hoặc Impact. Muốn tra method ngoài diff, chọn **Search entire commit** nếu repository đã được khai báo trong `config/repos.json`. Explorer điền sẵn SHA của PR.
3. Với toàn repository, chọn checkout đã khai báo và nhập SHA commit đầy đủ có trong Git cục bộ. Chọn **Index SHA** để tạo chỉ mục qua hàng đợi Jobs. Dùng **Search** trực tiếp nếu đã lập chỉ mục.
4. Tìm theo tên lớp, chữ ký hoặc file. Chọn **Flow** để xem hai phía, **Impact** để tìm caller, **Source** để đọc đoạn mã tại SHA. Dùng **Set path start**, tìm method đích rồi chọn **Path from …**. Đường ngắn nhất chỉ có ý nghĩa trong phạm vi đã duyệt.
5. Muốn so sánh, lập chỉ mục cả hai commit của cùng repository. Nhập SHA sau vào ô chính rồi điền SHA trước ở **Compare revisions**. Kết quả so sánh các fact Java có thể ghép theo file và chữ ký. Đổi tên hoặc chuyển file có thể tạo cặp thêm và xoá.

PR cũ vẫn hiển thị trong dashboard. Cần tạo lại context để dùng Explorer với PR chưa có snapshot v4. Việc lập chỉ mục repository độc lập với review và không gọi model.

## CLI

Ví dụ PowerShell với checkout đã được ánh xạ. Thay tên repository, đường dẫn và từ khóa cho phù hợp.

```powershell
$repo = 'owner/name'
$sha = git -C C:\src\name rev-parse HEAD
$base = git -C C:\src\name rev-parse HEAD^
node src/cli/arw.js explore index --repo $repo --sha $sha
$hits = node src/cli/arw.js explore symbol --repo $repo --sha $sha --query 'PriceRule#fee' --json | ConvertFrom-Json
$hits.nodes | Format-Table id,symbol,path,line
$id = $hits.nodes[0].id
node src/cli/arw.js explore flow --repo $repo --sha $sha --symbol $id --direction both --depth 5
node src/cli/arw.js explore impact --repo $repo --sha $sha --symbol $id
node src/cli/arw.js explore source --repo $repo --sha $sha --symbol $id
node src/cli/arw.js explore index --repo $repo --sha $base
node src/cli/arw.js explore diff --repo $repo --base $base --head $sha
node src/cli/arw.js explore symbol --repo $repo --pr 42 --query fee
```

Khi có nhiều kết quả, chọn đúng ID theo chữ ký và file. Lấy cả hai ID từ cùng graph cho `path --from ID --to ID`. Các truy vấn khác gồm `callers`, `callees`, `tests`, `data`, `effects` và `gaps`. Chỉ `symbol` hỗ trợ phân trang qua `--offset`. Truy vấn có thể lọc bằng `--resolution RESOLVED` hoặc `CANDIDATE`.

## Cấu trúc và bằng chứng

```text
1  Dashboard / CLI / MCP chỉ đọc của PR
                 ↓
2  Query trên một graph → duyệt chiều gọi hoặc chiều ngược
                 ↓
3  Snapshot của review | cache theo repository, SHA, tool và cấu hình Java
                 ↓
4  Git blobs tại commit → javac / phân tích cấu trúc → kiểm tra cạnh và hash
```

- `graph_v4` chứa nút, cạnh, vị trí bằng chứng, phạm vi và các đường gọi. `graph_v3` là bản tương thích có giới hạn trình bày. `coverage.gaps` mô tả thiếu sót khi phân tích, `cuts` mô tả giới hạn truy vấn.
- `RESOLVED` là đích tĩnh do javac xác định. `CANDIDATE` bao gồm triển khai interface, đối sánh cấu trúc, sự kiện và sink nhận diện từ mẫu. `execution` vẫn là `UNKNOWN`. Một entrypoint có thể không chạy trong môi trường cụ thể.
- Review mới đóng băng cả `static` và `flow-graph`. MCP chỉ truy vấn graph gắn với manifest của phiên đó. Không cho worker chọn checkout khác. Các công cụ `arw_graph_*` hỗ trợ symbol, callers, callees, flow, impact, path, data, effects và gaps.
- Để đưa semantic diff vào review Java, bật `ARW_JAVA_CAPABILITIES=on`, `ARW_JAVA_SEMANTIC_GRAPH=on`, `ARW_JAVA_BUSINESS_CHECKS=on`, `ARW_JAVA_ANALYSIS_LEVEL=diff` và `ARW_JAVA_SEMANTIC_CONTEXT=on`. Cần JDK có javac. Explorer riêng dùng javac với classpath rỗng trên snapshot tạm khi khả dụng. Không chạy build của repository.
- `DATA_DEPENDENT` cho biết caller dùng giá trị trong một biểu thức, phép gán hoặc return. Đây chưa phải bằng chứng giá trị đến được sink. `RETURN_UNUSED` chỉ nói về giá trị bị bỏ qua. `BOUNDARY_EXCLUDED` giới hạn ở so sánh số nguyên đơn giản, tham số trực tiếp và nhánh return sớm liền trước lời gọi. `CALL_ONLY` giữ lại quan hệ gọi khi thiếu bằng chứng mạnh hơn.

| Thành phần | Chi phí và giới hạn | Khi thiếu dữ liệu |
| --- | --- | --- |
| Flow | Mặc định 25 khai báo, 300 lượt duyệt, 5 bước ngược và 3 bước xuôi | Xem `SEED_LIMIT`, `VISIT_LIMIT`, `DEPTH_LIMIT`, `FORWARD_LIMIT` và các nhánh chưa duyệt |
| Impact | Theo caller 3 cấp mặc định. Các trường hợp phân giải được có thể mở rộng thêm trong Flow | Xem `AMBIGUOUS_DISPATCH`, `CALLER_SCOPE_LIMIT`, `UNRESOLVED_BINDING` |
| Index repository | Tệp nguồn hỗ trợ tối đa 1 MiB mỗi tệp. javac có ngưỡng `ARW_JAVA_AST_MAX_FILES`. Cache JSON lưu tại `runs/cache/program-graph` | Dùng phân tích cấu trúc nếu thiếu javac. Lập lại index sau khi đổi JDK hoặc khôi phục checkout |
| Query | Đọc toàn bộ JSON, duyệt O(V + E) cho mỗi chiều, mặc định 50 nút và tối đa 300 cạnh | Thu hẹp từ khoá, đổi điểm bắt đầu, kiểm tra `RESULT_LIMIT`. Chưa đo p95/p99 cho monorepo |

## Kiểm tra offline

```powershell
node scripts/test.js test/flow-v4.test.js test/explorer.test.js test/web-flow-graph.test.js
node scripts/flow-impact-benchmark.js audit <run-dir>
node scripts/flow-impact-benchmark.js compare <run-dir> <case-dir>
```

`audit` đếm cặp method liền kề trong chain cũ chưa thấy trong Impact. Một cặp thiếu có thể đến từ tìm kiếm mở rộng. `compare` và `replay` dùng lại Impact đã lưu, đọc lại các file có tên trong bằng chứng tại SHA cũ rồi dựng Flow. Đây là kiểm tra tính nhất quán cấu trúc trên phạm vi hẹp. Muốn đo precision và recall cần nhãn đúng sai độc lập cho đường gọi và tác động. Chỉ số này cũng chưa đo chất lượng kết luận của model.
