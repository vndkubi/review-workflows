# Triển khai workflow Reviewer

Cơ sở ban đầu là main 9af4769, backlog MVP-B ngày 17/12/2026. Mỗi lần chạy luôn do người chọn đúng một PR. Mục tiêu là kiểm chứng kết quả tới quyết định local. Không tự chọn PR, gửi comment, sửa code dự án được review hoặc kích hoạt review thật khi làm test.

| Bước | Đầu ra | Kiểm tra trước khi đi tiếp |
|---|---|---|
| 001–002 | Tái hiện xem A ghi B, bảo vệ phiên bản ở UI và CLI | A→A, A→B, hai tab, retry, đổi artifact |
| 003–004 | Profile reviewer, đối chiếu H/T/M và scope | Git fixture, fake gh, SPEC đã duyệt có provenance, diff-only |
| 005 | Manifest và coverage độc lập | Không nâng file bị bỏ, check thiếu hoặc empty lên pass |
| 006–007 | Attempt, owner trước fetch, budget toàn lượt | Tranh owner, cạn quota, timeout, cancel, recovery |
| 008 | Receipt, đọc lại, UI, quyền local | Test API, job, desktop và narrow trên scratch, không publish |
| 009 | Đối chứng offline, báo cáo | So cùng kịch bản, kiểm suite, ghi phần chưa chứng minh |

Giữ nguyên model Luna và pipeline kiểm chứng. G5 yêu cầu corpus có nhãn độc lập và ngân sách được cấp trước khi chạy thật. Không suy chất lượng model từ test kịch bản. Nếu profile mới không đạt, dùng chế độ đọc lịch sử và không kích hoạt nó. Việc đổi runtime làm context cũ cần refresh.

[Kết quả trước và sau, giới hạn và quyết định phát hành](reviewer-results.md)

## Cách chạy sau khi triển khai

Trong **New review**, bật **Reviewer mode (pilot)**, nhập một số PR đang mở và chưa là draft, kiểm tra giới hạn, bấm **Start reviewer session**. Chọn Ticket trống để xem diff-only. Nếu chọn Ticket, cần SPEC hợp lệ đã được người duyệt cho đúng PR. Có thể ghi liên kết ở màn hình SPEC, trường **Reviewer PR link**, theo dạng `owner/repo#123`. SPEC có nguồn từ PR phải khớp cả nguồn gốc. Chế độ này không dùng lại PR-derived ticket tìm thấy qua slug. Chọn profile thường để tiếp tục workflow cũ.

Ví dụ CLI minh họa, chỉ chạy với PR do người chọn và có ngân sách. Cần một clone đầy đủ đã map, remote GitHub khớp và gh đọc được PR.

```powershell
node src/cli/arw.js review --reviewer --repo owner/repo --pr 123 --minutes 30 --max-calls 32
```

Khi cần SPEC, dùng ticket đã tạo SPEC đầy đủ. Nếu ticket mới ở trạng thái LIGHTWEIGHT_READY thì chưa có SPEC để phê duyệt. Liên kết ở lúc duyệt SPEC và truyền thêm `--ticket TEAM-7` cho lệnh review. Ví dụ cho người đã đọc và quyết định duyệt SPEC tương ứng.

```powershell
node src/cli/arw.js gate approve --ticket TEAM-7 --gate SPEC --for-pr "owner/repo#123"
```

Mở đúng thư mục `Reviewer session` được in ra. Kiểm tra `snapshot.json`, `result.json`, `ledger.json` và báo cáo trong revision. CLI status cho biết version, chưa phải lệnh đồng ý. Để chờ bằng cách không ghi quyết định. Nếu tự động hóa phần hiển thị, đừng tự lấy version mới ở lúc ghi.

```powershell
node src/cli/arw.js gate status --run "<session-dir>" --gate REVIEW
node src/cli/arw.js gate approve --run "<session-dir>" --gate REVIEW --expected "<version-da-doc>" --request-id "<id-rieng-cho-quyet-dinh>"
```

Đổi approve thành reject nếu muốn bác kết quả. Mọi thao tác ghi REVIEW từ CLI cần `--expected`, kể cả profile cũ. Request ID cho quyết định dài 8–80 ký tự chữ, số, gạch ngang hoặc gạch dưới. Chỉ dùng lại khi gửi lại **cùng** quyết định nếu chưa nhận ACK. Tùy chọn `--request-id` của lệnh **review** là chuỗi hex thường 32 ký tự, mặc định do runtime tạo. Cùng mã và payload trên cùng PR trả lại trạng thái lượt đã nhận. Không tự retry khi bị từ chối.

## Cách hiểu kết quả

```mermaid
flowchart TB
 U[Reviewer chọn PR và bấm Start] --> G[Node giữ owner và kiểm input]
 G --> S[Snapshot và manifest theo attempt]
 S --> B[Planner và reviewer trong trần host]
 B --> V[Kiểm packet và đối soát coverage]
 V --> R[Đọc lại report và chốt receipt]
 R --> H[Người đọc bằng chứng]
 H --> D[Kiểm lại version và GitHub]
 D --> A[Ghi quyết định local hoặc yêu cầu đọc lại]
```

- Interface là dashboard hoặc CLI. Orchestrator là Node parent và worker chạy pipeline hiện hành. Dữ liệu là file trong `runs/prs/<id>/reviewer/attempts/<attempt>/`. Hạ tầng gồm gh, Git, WT riêng, executor, đồng hồ, owner và đĩa cục bộ.
- `completed` đòi kiểm chứng đầy đủ, có thể bao gồm finding. `zero_findings` chỉ có nghĩa là không còn finding hiệu lực trong phạm vi đã kiểm. `partial`, `failed`, `interrupted` hoặc `blocked` không cho approve. Chỉ reject partial khi có report đã xác minh và phiên vẫn hiện hành. `no_changes` không gọi model.
- Mã thoát của profile khi trả được kết quả là 0 cho completed, 1 cho partial/failed/cancelled, 2 cho no_changes hoặc lỗi CLI, 3 cho blocked. Crash có thể không có mã thoát. Kiểm tra receipt và trạng thái trên dashboard.
- H là head, T là tip nhánh đích, M là merge-base duy nhất. So cả tên nhánh và nội dung mô tả. Target tiến cũng có thể chặn dù diff không đổi. GitHub có thể thay đổi sau mốc kiểm tra. Không có transaction giữa local và GitHub.
- Giới hạn mặc định của profile thử là 32 calls và 30 phút có 30 giây dự phòng cuối lượt. Mỗi job tối đa hai lần gọi. Đây là ngưỡng thử cơ chế, chưa phải cấu hình tối ưu. Không bảo đảm trần tiền hoặc tổng token. Không có background service tự chạy tiếp sau reboot.

## Phục hồi và giới hạn

Nếu job không kết thúc hoặc WT thiếu, kiểm tra job log, session, ledger và owner.lock. Dừng nhận lượt mới trên PR khi không biết chắc chủ cũ và cây process đã dừng. PID có thể được cấp lại. So thời điểm bắt đầu, nonce, thư mục attempt, log và trạng thái process thật. Nếu đã xác minh chủ cũ chết thì lưu bằng chứng trước khi người vận hành xử lý lock mồ côi. Không tự phá lock theo tuổi. Khi cần chạy lại, người chọn Start mới. Tệp ghi dở không được tự nhận làm kết quả hợp lệ. Giữ dữ liệu cũ chỉ đọc. Đổi profile không làm context cũ hết drift.

| Đánh đổi | Giá trị | Chi phí hoặc rủi ro |
|---|---|---|
| WT và attempt riêng | Không trộn phiên, giữ hoạt động dev | Tăng dung lượng, chưa tự dọn lịch sử reviewer |
| Kiểm gh lúc mở và quyết | Phát hiện stale | Tăng truy cập mạng, offline chỉ đọc |
| Coverage nghiêm hơn | Không coi check chưa rõ là sạch | Có thể nhiều partial hơn |
| Lock cục bộ | Một writer cho từng PR | Không hỗ trợ nhiều máy cùng ghi hay client cũ bỏ qua lock |
| Xác minh trước khi ghi | Có thể phát hiện thay đổi bằng chứng | Chi phí đọc và băm theo số byte, chưa đo p95/p99 |

## Kế hoạch đo chất lượng riêng

Chạy `node scripts/reviewer-pilot.js` để kiểm kê evals/cases cục bộ. Khi đã có cặp chấm độc lập, truyền đường dẫn một tệp JSON cho cùng lệnh. Script chỉ đọc, không gọi model. Mỗi phần tử của mảng là một case với id, repo, mode (diff-only hoặc approved-spec), defects và critical chứa các ID chuẩn, independent, heldOut, labelsComplete. Mỗi arm baseline và reviewer chứa input cùng khóa head, target, base, manifest, model, effort, policy, budget và spec nếu có. Các trường matched, falsePositives, unknown, understood, falseApproval, seconds, tokens và cost do kết quả chấm cung cấp. Không điền chi phí thiếu bằng 0.

Dùng ít nhất 2 repo, mỗi mode tối thiểu 2 ca sạch và 4 ca có lỗi, ghim model Luna, cùng scope và ngân sách. Tách nhãn khỏi người chạy, tráo thứ tự báo cáo. Ghi thời gian từ khi mở báo cáo đến khi chỉ đúng phiên, blocker và phần chưa kiểm. Đối chiếu FP/FN và ca bỏ sót nghiêm trọng. Hội đủ điều kiện đo vẫn cần người quyết định phát hành. Không tự chọn PR cho pilot.
