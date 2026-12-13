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
