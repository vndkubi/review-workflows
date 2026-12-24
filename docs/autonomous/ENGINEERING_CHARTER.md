# Engineering Charter ARW · v1.0

Áp dụng cho vòng cải tiến ARW do người dùng khởi động. Giữ nguyên [quy ước dự án](../../AGENTS.md), quyền chọn PR, duyệt REVIEW và quyết định push của người dùng. Đây là chính sách cho người điều phối. Phần được thực thi bằng mã có trong [hướng dẫn controller](./CONTROLLER.md).

**Đích sản phẩm** là giúp tác giả và reviewer hiểu hành vi, phạm vi ảnh hưởng, mức quan trọng và yêu cầu nghiệp vụ liên quan. Mỗi kết luận phải chỉ ra bằng chứng, phần chưa kiểm chứng, cách phản biện và bước tiếp theo. Phạm vi hướng tới gồm thay đổi local, staged, commit, PR, tính năng, module, toàn kho, tiến hóa kiến trúc và truy vết yêu cầu, kể cả với model nhẹ hoặc tự host.

| Ưu tiên | Khi phải chọn |
|---|---|
| P0 | Giữ tính đúng kỹ thuật và nghiệp vụ, toàn vẹn bằng chứng, nhãn chuẩn và độ phủ bắt buộc. |
| P1 | Tăng precision, recall và phát hiện có ích, giải thích được hồi quy và kiến trúc. |
| P2 | Giúp người đọc hiểu và quyết định nhanh hơn, có thể kiểm tra lại. |
| P3 | Giảm token, lượt gọi, chi phí, độ trễ và tài nguyên, tăng thông lượng. |
| P4 | Đơn giản hóa để dễ bảo trì, mở rộng, kiểm thử và chuyển môi trường. |

Không dùng điểm tổng để bù cho vi phạm bắt buộc. Chọn đúng mục cần đọc trong vòng này.

1. [Chọn MVP, thông báo trước khi sửa, xác lập nghĩa vụ và nhìn lại](./LOOP.md).
2. [Chọn dữ liệu, model, kiểm tra UI và so sánh](./BENCHMARK.md).
3. [Xét phát hành, xử lý gián đoạn và dọn tài nguyên](./RELEASE.md).
4. [Tra cứu khả năng có sẵn trước khi xây thêm](./CAPABILITIES.md).

Một người điều phối giữ chung ID, giả thuyết, phạm vi, bằng chứng và hợp đồng. Nếu có skill cá nhân, dùng `brain-storm` cho phương án, `deep-research-agents` cho nguồn và phản chứng, `software-assurance` cho nghĩa vụ, `experiment-scientist` cho phép đo và khuyến nghị. Tái sử dụng kết quả còn đúng revision, cấu hình và giả định. Chỉ chia việc độc lập. Controller phải chạy được khi thiếu cả bốn skill.

**KEEP là khuyến nghị. Người có thẩm quyền quyết định phát hành.**
