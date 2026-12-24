# Biên bản bootstrap v1

**Phạm vi** — Đối chiếu với main tại `088d74c1738960e80deb0d834406d3b856c2ae98`, Node 22.23.4 trên Windows. Đây là biên bản thiết lập, không phải báo cáo A/B Luna. Chưa có B0 sản phẩm do người dùng phê chuẩn. Không dùng ngoại lệ bootstrap cho vòng sau.

## Kết luận

| Cổng | Trạng thái | Căn cứ hoặc điều kiện còn thiếu |
|---|---|---|
| CHARTER_READY | Có | [Charter v1.0](./ENGINEERING_CHARTER.md), quy trình, benchmark, phát hành và giới hạn được liên kết từ AGENTS.md |
| CONTROLLER_READY | Có trong phạm vi offline v1 | CLI, kiểm tra artifact, comparator tập cố định, gate, checkpoint và adapter Git đã thử riêng. Chưa chứng minh vận hành dài hạn |
| OFFLINE_EXPERIMENT_READY | Có cho clone cô lập | Chạy fixture và thử chính sách trên registry simulation. Phải duyệt baseline trước khi sử dụng dữ liệu thật |
| LIVE_PILOT_READY | Chưa | Cần ngân sách, cấu hình và dữ liệu Luna được phép, oracle độc lập, người xác nhận, đối soát receipt gốc và một pilot có giám sát |
| AUTONOMOUS_RELEASE_READY | Chưa | Cần baseline được phê chuẩn, thử live thành công, kiểm tra quyền ký, quy trình vận hành và đối soát remote được phép. Chưa chứng minh khả năng tự khôi phục qua nhiều phiên dài hạn |

Xem [bản đồ khả năng và kiểm toán cũ](./CAPABILITIES.md), [sơ đồ, trạng thái, lệnh tái hiện và thiết lập tin cậy](./CONTROLLER.md), [G01–G20](./RELEASE.md). Đã chọn CLI riêng để không đổi hash runtime của reviewer. Không thêm phụ thuộc, cơ sở dữ liệu, hook, quyền tự động hay dịch vụ nền. Hướng chỉ dùng comparator không đủ vì 12 KEEP trong 25 ca cũ chỉ tương ứng một lần xác minh phát hành giả lập. Không có bằng chứng cần một dịch vụ điều phối mới.

## Danh mục thay đổi

- Sửa AGENTS.md thêm liên kết. Tạo các tài liệu dưới docs/autonomous gồm ENGINEERING_CHARTER, LOOP, BENCHMARK, RELEASE, CAPABILITIES, CONTROLLER và BOOTSTRAP_READINESS.
- Tạo scripts/experiment.js và scripts/autonomous gồm controller, measure, gate, store và git. Tạo bốn tệp test/autonomous-*.test.js và test/fixtures/autonomous.js.
- Không xóa file dự án, không sửa source reviewer, không stage, không commit hay push bootstrap. Các file cá nhân và thay đổi chưa track có sẵn vẫn nằm ngoài phạm vi. Git diff thông thường chỉ thấy hai dòng thêm trong AGENTS.md vì tệp mới chưa stage.

## Oracle và ma trận bắt buộc

Các số là ID trong yêu cầu bootstrap, không phải mỗi số ứng với một hàm test. Oracle lấy từ chính sách trước khi đo. Một số ID có nhiều lớp kiểm tra.

| Nhóm | ID | Fixture và điều kiện mong đợi |
|---|---|---|
| So sánh | 01–09, 11–17, 23, 25, 27, 30–32, 34–35, 44, 48–49 | [measure](../../test/autonomous-measure.test.js) tính lại trên từng cặp, chặn sai nguồn và mẫu số, bắt hồi quy, kiểm retry và mức tối thiểu |
| Điều phối | 10, 18–24, 26, 28–29, 33, 36–46, 50 | [controller](../../test/autonomous-controller.test.js) đối chiếu gate và trạng thái, ký bằng khóa nhất thời, giả lập lỗi thao tác, giữ lại chi phí, chặn dữ liệu mô phỏng |
| Git | 20, 38–39, 47, 49 | [git](../../test/autonomous-git.test.js) chụp cây thực, so index, xác minh parent, push giữa hai thư mục cục bộ và đối chiếu SHA |
| Khởi động lại | 21, 42, 44, 50 | [CLI](../../test/autonomous-cli.test.js) tạo repo sạch, gọi từng tiến trình từ cwd khác, chỉ cho phép giao thức Git file, không có origin |

**Hồi quy phát hiện trong quá trình làm** — Chênh lệch 7/10 và 6/10 cần đạt ngưỡng 0,1. Trừ số đếm trước khi chia tránh sai số ngay tại biên này. Lần đối soát sau từng có thể bỏ một retry thiếu usage và được EVALUATED. Test yêu cầu giữ MEASUREMENT_PENDING khi bỏ khoản đó hoặc giảm phần đã biết. Chỉ bổ sung phần thiếu mới cho phép kết thúc. Không sửa oracle để hợp thức hóa kết quả.

## Kết quả đo cuối

| Phép kiểm | Kết quả | Giới hạn |
|---|---|---|
| TESTED_OFFLINE và TESTED_INTEGRATION, bốn tệp test mới với GIT_ALLOW_PROTOCOL=file | 43/43 đạt trong 78,229 giây. 50 ID có assertion trong các nhóm trên, 0 ID thất bại, 0 ID bỏ qua | Đây là độ phủ tình huống offline. Git dùng bare mirror cục bộ, không thử push công khai |
| npm test, JDK 17.0.12 ưu tiên thư mục bin thật trong PATH của tiến trình | 2.153 test, 2.152 đạt, 0 lỗi, 1 bỏ qua, 1.019,906 giây | Thiếu ruff cho kiểm thử tích hợp công cụ thật. Không coi thời gian toàn suite là latency controller |
| Kiểm tra CLI và tài liệu | --help chạy được, replay đa tiến trình từ thư mục ngoài, liên kết local và git diff --check đã kiểm tra | Không đo mạng toàn máy. Không gọi dịch vụ model hay gửi dữ liệu đến remote thật trong bootstrap |

Lượt npm test ban đầu khi còn đang tạo file có 2.105 đạt, 8 lỗi kể cả test con và 1 bỏ qua. Test comparator chạy trước khi module có mặt. Demo chạm timeout 60 giây rồi đạt 2/2 khi chạy riêng. Java cache lỗi cả trên bản trích xuất HEAD gốc tại test/arw-v2-phase2-brain-ast-oracle.test.js dòng 106. Launcher Oracle trên PATH không có file release ở vị trí src/lib/java-ast.js dùng để lập khóa. Đặt thư mục bin của JDK thực lên trước PATH riêng cho tiến trình, bốn tệp Java đạt 26/26. Sau đó chạy lại cả suite như trên. Không đổi timeout hoặc PATH hệ thống.

Để tái hiện, chạy các lệnh trong hướng dẫn CLI và `npm test` với JDK thực đứng trước launcher trên PATH. Kết quả Python và đối chiếu dữ liệu lịch sử nằm trong bản đồ khả năng. Không xác nhận được model hoặc mức reasoning của phiên kỹ thuật từ artifact. Không dùng dữ liệu phiên này làm ground truth.

**Dọn tạm** — Fixture CLI và Git dùng thư mục do test sở hữu. Kiểm thử cleanup từ chối thư mục có tệp cần giữ, còn hoạt động hoặc sai chủ. Còn một bản trích xuất HEAD riêng trong Temp do chính sách môi trường chặn xóa và hai log npm test của bootstrap. Không cần các tệp này để chạy controller. Không chỉnh sửa dữ liệu lịch sử hay dọn Temp chung.

## Tám vòng SIMULATED

| Vòng | Dữ liệu đưa vào | Kết quả |
|---|---|---|
| 1 | Giảm recall | DISCARDED, không dùng lại giả thuyết thất bại |
| 2 | Thiếu offline | INCONCLUSIVE |
| 3 | Đạt mục tiêu, thiếu báo cáo | G16, chưa có quyền |
| 4 | Đủ hồ sơ, hai chữ ký test và remote giả cùng SHA | Nâng B* đúng một lần, B0 giữ nguyên |
| 5 | Dừng sau khi giữ chỗ | Hai lần resume giữ nguyên 2.000 token, đối soát 1.120 token, không đo lặp |
| 6 | C thay đổi | Gate và report chặn tree lệch |
| 7 | Mất receipt và SHA không khớp | PUSH_PENDING, không push lại. Fixture khôi phục checkout giả để thử vòng 8, không coi thao tác cũ đã thành công |
| 8 | Yêu cầu 10.001 trên hạn mức 10.000 token | Chặn, giữ nguyên số dư |

Đây là fixture tạo dữ liệu giả cho cả hai người ký và Git adapter trong registry test. Không có bằng chứng người thật đã ký. Ca riêng kiểm tra mất receipt sau khi remote đã đổi, chỉ nâng B* sau lần đọc lại SHA. Một ca khác giữ khóa khi có yêu cầu ghi thứ hai. Chưa thử mất điện, ghi đĩa lỗi, hai máy hoặc cạnh tranh thực trên remote.

## Chi phí, độ trễ và giới hạn

| Thành phần | Tài nguyên và đánh đổi | Khi lỗi |
|---|---|---|
| Comparator | Map trong bộ nhớ theo số hàng, nhãn và attempt. Thời gian tuyến tính theo số phần tử với hợp đồng cố định, không có chi phí model nội tại | Không đủ cặp thì dừng kết luận |
| Registry | Một khóa cục bộ, đọc và ghi lại toàn bộ checkpoint. Tìm tập trùng theo cặp ca giữa các vòng có thể tốn bậc hai theo số ca. Giữ object theo hash để không chép lại raw data | Sai digest hoặc mốc cũ thì dừng và đối chiếu sao lưu |
| Git | Nhiều subprocess mỗi snapshot, đọc index và nội dung, có thể tạo object Git chưa được tham chiếu. Không đổi index người dùng khi chụp | Từ chối khi sai scope. Không tự force push hoặc tự thử lại |
| Vận hành | Không có số đo p95, p99, tải dài hạn hay mức tiết kiệm sản phẩm. Hai người ký và kiểm chứng thủ công là chi phí cần tính | Không có người ký thì dừng ở báo cáo |

**INSTRUCTION_ONLY** — Chọn MVP, giám sát chất lượng dữ liệu và UI, reflection vòng 5/10, xác nhận người dùng đã nhận báo cáo và quản lý người ký. **NOT_VERIFIED** — Nguồn gốc dữ liệu Luna, phí thật, giới hạn chi phí ngoài registry, điều kiện remote sản xuất, thời gian hoạt động và hiệu quả sản phẩm. Không có lý do suy ra tiết kiệm token thật từ fixture.

## Trước continuous goal

1. Người dùng xem thay đổi và phê chuẩn revision bootstrap trên main. Xác nhận clone sạch, origin, quyền và cách sao lưu registry.
2. Chạy lại suite trên revision đó với JDK phù hợp. Giải quyết mọi ca thất bại trước khi phát hành.
3. Khóa danh sách nghĩa vụ, bộ ca, nhãn chuẩn, phân bổ holdout, mức cải thiện có ý nghĩa, giới hạn chi phí và phương pháp kiểm chứng nguồn gốc. Chỉ dùng v1 nếu chính sách tập cố định phù hợp.
4. Chạy một pilot Luna do người dùng khởi động sau khi được cấp ngân sách. Kiểm tra độc lập từng receipt và dữ liệu đã nhập, thử khôi phục khi gián đoạn. Chỉ xem xét phát hành sau khi người giữ quyền xác nhận cụ thể.
