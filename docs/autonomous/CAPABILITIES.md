# Bản đồ khả năng trước bootstrap

Đối chiếu mã ARW tại `088d74c1738960e80deb0d834406d3b856c2ae98`. Đường dẫn thư viện dưới đây tính từ [src/lib](../../src/lib/). Cột tái sử dụng gồm cả nguồn dữ liệu có thể đối chiếu thủ công. Chỉ hàng ghi rõ gọi trực tiếp mới hàm ý tích hợp bằng mã.

| Khả năng | Hiện có | Tái sử dụng | Khoảng trống | Xử lý ở v1 |
|---|---|---|---|---|
| Điều phối review | `driver.js` dòng 5–9, `freeze.js` | Kiểm tra ngữ cảnh quanh subprocess và vòng sửa | Phiên review không định danh toàn bộ cây Git ARW | Giữ nguyên reviewer, khóa thêm nội dung candidate |
| Profile và benchmark | `reviewer-benchmark.js` hàm request, prepare, dispatch và `reviewer-study.js` | Task trên snapshot đã niêm phong, test [reviewer-benchmark](../../test/reviewer-benchmark.test.js) | Chạy task lịch sử chưa đủ để xác nhận A/B sản phẩm | Ghim cùng workload và model, yêu cầu đối soát từng nhánh |
| Eval | `eval.js`, `eval-stats.js` và [test thống kê](../../test/eval-stats.test.js) | Nhãn, chạy lặp, so cặp, bootstrap theo ca khi phù hợp | Khác phiên bản công cụ có thể không so được trong eval | Chính sách tập cố định riêng, không tự gán CI |
| Chi phí | `context-budget.js` dòng 18, `reviewer-usage.js`, `eval-measure.js` hàm receiptsOf và costOf | Đối chiếu receipt và bảng giá nếu có, [test usage](../../test/assurance-usage.test.js) | Ước lượng đầu vào không chứng minh lượng tính phí | Dự trữ riêng, cộng mọi attempt, chặn usage chưa rõ |
| Quyết định | `artifacts.js` hàm verifyArtifacts, `runs.js` hàm recordGate và [test gate](../../test/gate-invalid.test.js) | Mẫu ràng buộc quyết định với digest | Duyệt SPEC hoặc REVIEW không cấp quyền phát hành ARW | Tách hai vai trò xác nhận độc lập và ủy quyền theo phạm vi |
| Tiếp tục | `reviewer-checkpoints.js` hàm read, save và `reviewer-continuation.js` hàm authorize, restore | Xác nhận danh tính trước khi dùng lại bước cũ | Không giữ B* giữa nhiều thử nghiệm | Checkpoint cấp controller, kiểm tra phiên và khóa ghi |
| Nghiệp vụ | `project-policy.js` hàm verifySources, `evidence-graph.js`, `assurance.js` hàm project | Lập kế hoạch từ nguồn và quan hệ trong graph | Quan hệ cùng unit chưa chứng minh thực thi | Khóa danh sách nghĩa vụ, đối chiếu kết quả có nguồn |
| Báo cáo | `report.js` hàm loadArtifacts | Tạo view từ artifact đã kiểm tra | Thiếu so B0, B* và C của vòng cải tiến | Tái tạo báo cáo từ phép đo để kiểm tra nội dung |
| Git và test | `git.js` hàm worktreeGit, [pre-push](../../.githooks/pre-push), [test runner](../../scripts/test.js) | Gọi trực tiếp runner trong kiểm chứng offline | Helper đọc Git và hook chạy suite chưa xác nhận nội dung commit hay SHA remote | Adapter phát hành riêng, giữ nguyên hook |
| Lưu trạng thái | [util.js](../../src/lib/util.js) hàm sha256Value, writeJsonAtomic, writeFileAtomic | Gọi trực tiếp canonical JSON, băm và đổi tên tệp tạm | Ghi nguyên tử một tệp chưa ngăn hai chủ cùng cập nhật | Thêm khóa và đối chiếu B* khi cập nhật |
| Skill cá nhân | `coverage.py` hàm aggregate và `experiment.py` hàm arm, compare | Định nghĩa nghĩa vụ, đối chiếu ca và lần lặp, quy tắc chặn thiếu bằng chứng | Locator hợp lệ chưa chứng minh nguồn, revision C chỉ kiểm tra nếu được ghim, comparator nhận khai báo passed | Bắt buộc định danh nội dung, đọc artifact, tách xác nhận bên ngoài. Không phụ thuộc Python lúc chạy |

## Kiểm tra lại lịch sử

Đã đọc lại bộ `orchestration-7ec998cb` khi bootstrap, đối chiếu `matrix.json` theo ID với `oracle.json` thay vì chỉ đọc cờ passed. Khớp 25/25 ca bắt buộc và 11/11 ca bổ sung. Trong 25 ca có 12 KEEP và chỉ 1 MOCK_VERIFIED. Cả 36 ca đều không được phép phát hành thật. Trong `routing.json`, kết quả khớp kỳ vọng 8/8. Lịch sử `final.json` qua 5 vòng lần lượt là DISCARD, INCONCLUSIVE, REPORT, MOCK_VERIFIED, INCONCLUSIVE. B* đổi ở vòng 4 thành `build-4`, trùng checkpoint. Đây là kiểm tra hồ sơ đã lưu, chưa tái chạy mô phỏng hay xác nhận clean replay lịch sử. Không dùng thư mục tạm này khi controller chạy.

Chạy lại tại thư mục từng skill với Python và tùy chọn bỏ ghi bytecode. Assurance đạt 17/17 bằng `python -B -m unittest discover -s scripts -p "test*.py"`. Scientist đạt 33/33 bằng `python -B -m unittest discover -s tests -p "test*.py"`. Các test chỉ xác nhận hành vi script trong mẫu đó. Quy tắc giao tiếp, tự phản tỉnh và trách nhiệm người xác nhận là hướng dẫn vận hành.
