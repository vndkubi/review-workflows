# System Knowledge Bank

## Phase 0 — đối chứng

Mốc f755554, Node 22.23.4 trên Windows. Chạy `node scripts/test.js test/skb-baseline.test.js` trong checkout có Git. Test tạo hai repo tạm, không dùng model. Fixture giữ nhãn độc lập với kết quả grep.

| Thay đổi | Kết quả cần kiểm tra |
|---|---|
| GET /api/cart/total/{id} | HEAD có Android.kt, Web.ts và Split.ts. v1 có thêm Old.swift. README và POST không phải consumer của GET. |
| Đảo HEAD và v1 | Tập cặp revision và consumer không đổi. |
| Jakarta REST POST /refund | SDK gọi endpoint. Refund ghi repository và phát sự kiện. |
| javax.ws.rs GET /legacy | Giữ riêng API legacy. |
| Đổi thân CartController.total | Blob mới chỉ ở một file. Quan hệ và flow phụ thuộc cần được kiểm tra lại. |
| Xóa CartController | Giữ consumer chưa phân giải. Không giữ provider đã xóa. |
| PR chưa merge | Thay đổi chỉ nằm trong overlay. |
| File unknown.xyz | Có bản ghi kiểm kê và lý do không parse. |

Đối chứng HTTP của đường cũ ở HEAD ghi nhận 2 đúng, 2 nhầm, 1 thiếu. Đổi ref chính làm Old.swift xuất hiện. Đây là kết quả tìm ứng viên trên fixture, chưa đo chất lượng finding.

Cây server có 8 file. Index cũ đọc 5 file Java. Ba lượt đọc v1, v1, HEAD có số cache miss lần lượt 5, 0, 1. Thời gian tương ứng 930, 1224, 2197 ms khi cùng chạy bộ test đầy đủ, RSS đỉnh của tiến trình test 58192 KiB. Không dùng thời gian này để ước tính tốc độ trên máy nhàn rỗi.

## Phase 1 — đăng ký nguồn

Đăng ký checkout bằng onboarding hiện có. Dữ liệu System nằm dưới `ARW_RUNS_DIR/knowledge-bank` và không thay đổi cấu hình repo gốc.

```powershell
node src/cli/arw.js kb init shop
node src/cli/arw.js kb add-source shop --repo example/server --role backend --ref origin/master
node src/cli/arw.js kb add-source shop --repo example/client --role android --id mobile --root app --refs v1,v2
node src/cli/arw.js kb update-source shop --id mobile --refs v2,v3
node src/cli/arw.js kb sources shop
node src/cli/arw.js kb status shop
node src/cli/arw.js kb remove-source shop --id mobile
```

Dùng ID chữ thường, chữ số, dấu gạch ngang hoặc gạch dưới. Đặt ID khác nhau nếu nhiều source dùng chung repo. Khi không truyền `--ref`, ARW tìm nhánh mặc định qua remote HEAD cục bộ, sau đó thử nhánh hiện tại rồi HEAD. Kiểm tra lại bằng `kb sources` trước khi scan.

Chọn `kb init shop --backend pack` để dùng bản nén, kể cả khi cần chuyển dữ liệu sang Node 20. Mặc định dùng SQLite nếu runtime có hỗ trợ. Backend được ghi vào manifest khi tạo. Manifest khác phiên bản bị từ chối để bảo toàn dữ liệu. Xóa source chỉ thay đổi registry và bỏ liên kết snapshot đang dùng, giữ nguyên checkout.

## Phase 2 — kiểm kê

Chạy `node src/cli/arw.js kb scan shop --mode quick` rồi `node src/cli/arw.js kb coverage shop`. Lệnh đọc các ref đã có trong checkout, không gọi model. `kb pause shop` yêu cầu dừng sau batch hiện tại. `kb resume shop` kiểm kê lại revision và tái sử dụng các object đã ghi. `kb retry shop --failed` thử lại cả file chưa đọc được và lỗi parser. Trạng thái PENDING có file chưa xử lý. PARTIAL gồm cả loại file chưa hỗ trợ, submodule, file quá lớn và bản ghi thiếu revision. INDEXED chỉ phản ánh xử lý kỹ thuật.

`node scripts/benchmark-skb.js` tạo Git tree tạm từ 100 tới 100.000 đường dẫn có cùng blob nhỏ. Lượt 100.000 trên SQLite khi máy cùng chạy test mất 144252 ms với cache trống và 43340 ms với 100000 cache hit. RSS đỉnh tiến trình tới cuối lượt là 213296 KiB. Không ngoại suy sang source phức tạp.

## Phase 3 — đồ thị

Sau khi quét, `node src/cli/arw.js kb graph shop` xuất nodes, edges và reverse theo ID. Mỗi node giữ source, ref, SHA, blob, đường dẫn và số dòng. Quan hệ gọi có một tên trùng chỉ là CANDIDATE. AMBIGUOUS có nhiều đích, UNRESOLVED chưa có đích xác định. ID đích chưa phân giải là mã tra cứu khoảng trống, không phải vị trí có thể trích dẫn.

Bộ trích xuất tĩnh nhận diện một số mẫu khai báo Spring, JAX-RS, listener, XML, JSON OpenAPI và SQL. Các mẫu phức tạp, cấu hình động, XML nhiều dòng và Java annotation ghép có thể không phân giải được. Trạng thái INDEXED không xác nhận đã hiểu toàn bộ contract. Chạy scan lại sau khi nâng phiên bản bộ trích xuất.

Lượt benchmark cũ chạy xuyên thời điểm thay mã scanner đã bị đổi khóa giữa hai lần đo. Phiên bản extractor được cố định lúc nạp module. Chạy lại độc lập trên 100000 đường dẫn cho kết quả 43842 ms và 11882 ms, lượt sau dùng lại 100000 bản ghi.

## Phase 4 — liên kết client

Graph tìm các ứng viên CONSUMES theo HTTP method và route. Phạm vi gồm một số dạng fetch, Axios, Retrofit, URLSession và đường dẫn ghép từ hằng. Trường hợp chưa nhận diện host hoặc phương thức cần xem gap. Trùng đường dẫn không chứng minh tương thích. Đối chiếu fixture cho 3 consumer tại HEAD và 4 tại v1, không dùng các tỷ lệ này để dự báo precision trên repo thực.

Trích dẫn code từ repo liên quan có nhiều SHA phải kèm `source_ref_id` bằng SHA đầy đủ thuộc tập đã freeze. Trường `revision` dành riêng cho base và reviewed của repo chính. Một SHA vẫn chấp nhận packet cũ. Khi nâng runtime hoặc schema phải refresh context cũ.

## Phase 5 — đồng bộ tĩnh

- `kb sync shop --check` so SHA mục tiêu với snapshot. `kb sync shop` lấy phiên bản, dùng lại fact theo blob và dựng lại quan hệ trên tập revision mới. Không có job AI.
- `kb history shop` liệt kê snapshot đã publish. `kb diff shop --from <sha256> --to <sha256>` cho biết node thêm, xóa, đổi và các node phụ thuộc theo đồ thị cũ lẫn mới.
- Dùng `origin/master` để theo dõi remote. Tên nhánh không kèm remote, HEAD và tag được đọc cục bộ. Lệnh sync tạo ref riêng dưới refs/arw để giữ commit đã dùng khi nhánh đổi lịch sử. Không checkout hoặc pull. Ref và snapshot được giữ lại, cần dự trù dung lượng đĩa.
- Remote không truy cập được sinh UNKNOWN và gap, không thay bằng HEAD cục bộ. Chỉ đọc snapshot đã công bố qua manifest. Khi tạm dừng, dùng `kb resume shop` rồi sync lại để phát hành snapshot mới. Không sửa dữ liệu trong runs.

Test với remote local kiểm tra ref tiến lên và quay lui, thay đổi phiên bản client, mất remote, lock writer, pause, kiểm tra digest và đối chiếu graph với bản dựng mới.

## Phase 6 — ứng viên luồng nghiệp vụ

Sau `kb sync shop`, chạy `kb flows shop` để đọc luồng từ entrypoint tới tác động, chỉ mục ngược triggers, nhóm chu trình, độ phủ và gap. Dùng `--snapshot <hash>` để xem phiên bản cũ. Thuật toán gom các thành phần liên thông mạnh trước khi duyệt hai chiều. Cạnh trùng tên chưa chắc chắn có thể tạo ứng viên, không tự xác nhận business rule. Nhánh bị giới hạn giữ frontier trong TRAVERSAL_PENDING. UNEXPLAINED_EFFECT cho biết chưa tìm thấy tác nhân cho thao tác có tác động. Không diễn giải chỉ số mapped_effects thành độ phủ nghiệp vụ thực tế.

## Phase 7 — phân tích do người dùng khởi chạy

Chỉ `kb analyze` khởi chạy model. Dùng `kb flows shop` chọn ID rồi chạy `node src/cli/arw.js kb analyze shop --flow <id> --calls 1 --input 20000 --output 3000`. Có thể thay `--flow <id>` bằng `--mode standard` cho flow có tác động đã nhận diện hoặc `--mode deep` cho tất cả ứng viên. Mỗi lần thử lại phải được người dùng khởi chạy. Ngân sách là tổng tích lũy cho snapshot và phiên bản reasoning, kể cả repair. Khi cần tăng ngân sách, chỉ tăng sau khi kiểm tra receipt. Trần token dùng để ngăn lần gọi tiếp theo, không bảo đảm cắt một response đang chạy.

Dữ liệu nguồn chỉ là evidence. Kết quả COMPLETE cho biết job đã nhận được output hợp lệ về cấu trúc, chưa xác nhận tính đúng của diễn giải. Pilot với gpt-6-luna trên Appsmith 73c8458, HealthCheckControllerCE.getHealth, ghi nhận 1 call trong 13078 ms, 14606 input và 384 output token. Model chỉ ra bước đóng gói ResponseDTO, không tự gán đường dẫn khi thiếu định nghĩa URL. Đây là một flow hẹp, chưa đo recall thực tế. Đã chỉnh cách tính giới hạn output và cache sau pilot, kiểm tra bằng executor giả lập.

## Phase 8 — kiểm tra bằng chứng

`kb audit shop` đối chiếu Git blob, dòng, SHA, hash trích đoạn và flow. SOURCE_MATCHED xác minh trích đoạn, chưa chứng minh diễn giải. Mẫu số bằng 0 có ratio null. Mỗi luồng chưa chạy AI có AI_PENDING.

`kb feedback shop --snapshot <hash> --flow <id> --by <user> --subject cancel-minutes --basis OBSERVED --decision confirm --text 15` ghi nhận ý kiến người dùng. Basis hỗ trợ SPECIFIED, OBSERVED, TEST_EXPECTED, CLIENT_EXPECTED, INFERRED. Dùng confirm, correct, reject hoặc retire. Audit so sánh giá trị văn bản mới nhất theo cùng flow và subject giữa các basis. Mâu thuẫn cần người kiểm tra, không tự quyết định đúng sai. Khi phụ thuộc thay đổi, quyết định cũ bị đánh dấu STALE. Thao tác này độc lập với gate SPEC và REVIEW.

## Phase 9 — góc nhìn theo PR

Overlay tái dựng base và head của PR từ Git objects, dùng revision đã pin cho repo khác. Chỉ object cache dùng chung được bổ sung. Inventory hiện tại và snapshot System không bị thay thế bởi PR. Nếu master mới hơn PR thì API đã xóa trên master vẫn được tìm trong base tương ứng. Mỗi unit nhận tập flow đi qua file được chọn, consumer, nghĩa vụ điều tra và gap. Phạm vi theo file có thể lấy thêm method không thay đổi. Khác fingerprint là tín hiệu cần kiểm tra, chưa khẳng định có thay đổi nghiệp vụ.

## Phase 10 — tích hợp review

Đặt `ARW_SKB_MODE=shadow` để ghi skb-shadow.json độc lập hoặc `review` để tham gia planning và coverage. Mặc định off. Chọn `ARW_SKB_SYSTEM=shop` nếu nhiều System cùng chứa repo. `ARW_SKB_SYNC=before-review` đồng bộ tĩnh trước khi chọn context, còn manual chỉ kiểm tra và bỏ qua dữ liệu cũ. Không chế độ nào tự chạy reasoning.

Trong review, thay đổi digest làm mất hiệu lực plan và context. Không carry over packet có SKB. Context giữ orientation theo snapshot và ref. Reviewer phải dẫn code cho các coverage ID skb, không được dẫn chính orientation. Nếu không có packet nào xác minh check bắt buộc, runtime ghi gap và review không hoàn tất. Thiếu reasoning tùy chọn xuất hiện ở phần gap riêng. Cấu hình không hợp lệ hoặc mất remote vẫn cho các worker còn lại chạy. Dùng các bước ticket, spec và gate hiện có, không tự đổi yêu cầu đã duyệt.

## Phase 11 — dashboard

Mở Knowledge, tạo System, chọn repo đã onboarding và nhánh theo dõi, thêm tag nếu cần. Sync sources cập nhật snapshot. Quick scan chỉ kiểm kê cục bộ. Chọn Business flows để xem trích đoạn mã theo SHA. Quyết định của người dùng được lưu qua Save decision. Các trang API, quan hệ, quyết định, khoảng trống và mâu thuẫn phân trang 30 mục. Mở Manual AI analysis rồi chọn Analyze this flow hoặc một chế độ theo nhóm để chủ động khởi chạy. Các nút scan và sync không gọi model.
