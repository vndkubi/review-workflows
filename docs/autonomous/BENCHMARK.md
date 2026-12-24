# Đo hiệu quả trên công việc thật

## Chọn dữ liệu trước khi xem kết quả

Ưu tiên clone local có test, nhiều module, lịch sử PR hữu ích, bằng chứng nghiệp vụ độc lập và revision tái hiện được. Nếu cần, chọn từng kho công khai phù hợp và dùng thư mục dự án do người dùng cấu hình. Không clone hàng loạt, ghi đè thay đổi local hoặc chạy script chưa tin cậy trực tiếp trên host.

Lập danh mục dần cho ứng dụng Java/Spring, monorepo TypeScript, extension trình duyệt, thư viện Python và Java, frontend, hệ phân tán, dự án legacy và công cụ lập trình viên. Ghi URL, license, commit, base/head, lý do chọn, giới hạn và chỉ dấu trùng lặp. Tách diff-only khỏi ticket có SPEC. PR đã merge vẫn có thể sai.

Tách tập khám phá, xác nhận và holdout trước khi thử. Tách cả các bản sao của cùng thay đổi. Ghi fingerprint tập, nguồn và phiên bản nhãn, giới hạn lượt sử dụng và lần mở holdout kể cả khi thất bại. Khi lộ đáp án hoặc hết lượt, ngừng dùng tập đó để xác nhận. Đổi tên tập không đặt lại hạn mức. Kiểm tra người gán nhãn độc lập với reviewer, nguồn đối chiếu và cách xử lý bất đồng. Nhãn thiếu chứng cứ phải để chưa xác minh.

## Model và chi phí

Vai trò kỹ thuật theo cấu hình mục tiêu là GPT-6.3 Astra reasoning medium. Ghi danh tính thực tế nếu biết. Giữ `gpt-6-luna` làm reviewer chuẩn cho A/B thật cùng PR. Không dùng Astra trợ giúp reviewer, sửa đáp án hay làm nguồn nhãn duy nhất. DeepSeek Flash, GLM và model nhẹ hoặc tự host BYOK chỉ dùng trong phép so bổ sung được cấp quyền và ngân sách riêng. Khi lỗi, ghi provider và trạng thái, không tự chuyển provider.

Với model nhẹ, cắt theo ngữ nghĩa để gửi đủ bằng chứng trong gói nhỏ, điều chỉnh độ lớn theo việc, kiểm tra bằng mã và chỉ sửa phần sai. Tái tính phần thay đổi, xác minh độ mới của cache theo nguồn, policy, model và cấu hình. Giữ giao diện độc lập model. Đo chi phí trên mỗi kết quả hữu ích đã xác minh, tính cả request lỗi và retry. Tách chi phí engineering khỏi runtime review. Thiếu usage khác với dùng 0 token. Chưa có đơn giá thì chưa suy ra tiền.

## Quy tắc v1 cho tập cố định

- Ghép từng repo, revision và lần lặp của B* với C. Ít nhất hai ca và hai lần lặp mỗi ca theo hợp đồng v1. Các lần lặp cùng PR đo biến thiên nội bộ, không tăng số PR độc lập. Lý do chọn cỡ mẫu phải gắn với phạm vi kết luận. Chỉ so tích lũy với B0 tương thích.
- Giữ mọi lần thất bại trong sổ, đối chiếu receipt từng attempt với nguồn ngoài. Thiếu hàng, sai danh tính, thiếu nhãn, thiếu đo thật cho kết luận sản phẩm hoặc thiếu căn cứ về bất định dẫn đến INCONCLUSIVE.
- Với dữ liệu hợp lệ, precision, recall và coverage không được giảm trên bất kỳ cặp nào. Vi phạm dẫn đến DISCARD dù tiết kiệm token. Lợi ích là B* trừ C cho token và C trừ B* cho tỷ lệ. Ngưỡng tỷ lệ 0,01 tương ứng 1 điểm phần trăm. Giữ guardrail bằng nhau được phép.
- Với mục tiêu chính, nếu mọi cặp đạt hiệu ứng tối thiểu và qua guardrail, khuyến nghị KEEP. Nếu ngay cả cặp tốt nhất cũng dưới ngưỡng, DISCARD. Nếu có cặp đạt và cặp hụt, INCONCLUSIVE. Min–max mô tả mẫu quan sát, không phải khoảng tin cậy. Phép đo mô phỏng chỉ có giá trị trong mô phỏng.
- Nếu cần suy rộng ngoài tập cố định, đăng ký trước phương pháp, đơn vị độc lập và mức tin cậy phù hợp. Cân nhắc bootstrap theo ca của ARW khi cấu trúc mẫu phù hợp. Không coi số lần lặp là mẫu độc lập, không gán độ tin cậy cho một hệ số nhiễu tùy chọn. Nếu phương pháp chưa được hỗ trợ, giữ kết luận suy rộng ở INCONCLUSIVE.

## Khi thay đổi giao diện

Dùng trình duyệt thật, dữ liệu Review Model thật được phép, cùng dataset và viewport trước/sau. Kiểm tra desktop, mobile, bàn phím, khả năng tiếp cận, thứ tự thông tin, kiểu chữ, độ dễ đọc và khả năng mở dần chi tiết. Bao phủ dữ liệu lớn, trống, đang tải, thiếu một phần và lỗi.

Cho người mới tìm trạng thái, tác giả PR tìm bằng chứng và reviewer bận quyết định bước tiếp theo. Ghi số hoàn thành trên tổng lượt, thời gian, số thao tác, lỗi và lần quay lại. Lưu bằng chứng trước/sau có che dữ liệu riêng. Tách quan sát AI khỏi phản hồi người thật. Chưa chạy được bước bắt buộc thì giữ khoảng trống trong báo cáo.
