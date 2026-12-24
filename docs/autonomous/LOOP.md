# Một vòng cải tiến

## Chọn vấn đề

Gắn một loại chính `PRODUCT`, `QUALITY`, `EFFICIENCY`, `UX`, `SIMPLIFICATION`, `INFRASTRUCTURE` hoặc `RESEARCH`. Bắt đầu từ quyết định người dùng đang gặp khó. Với hạ tầng, chỉ rõ kết quả sản phẩm hoặc khoảng trống kiểm chứng nào cần nó. Dừng mở rộng controller và benchmark khi chưa nêu được giá trị tiếp theo.

Tự do chất vấn giả định, tìm cơ hội ngoài roadmap, suy ngược từ kết quả sai, mượn thuật toán từ lĩnh vực khác hoặc thiết kế lại kiến trúc có căn cứ. So giữ nguyên với sửa nhỏ, bỏ bước thừa, thay phần model làm được bằng tính toán tất định và hướng mới. Mỗi hướng cần cơ chế tạo giá trị, kết quả kỳ vọng, phép bác bỏ và chi phí hoàn tác. Chỉ lặp giả thuyết đã thất bại khi có điều kiện mới, ghi ID cũ và bằng chứng thay đổi.

## Trước khi sửa

Kiểm tra HEAD, branch, remote, index, thay đổi chưa track, phiên đang chạy và vùng bị đóng băng. Giữ nguyên việc của người dùng. Gửi mẫu dưới đây bằng tiếng Việt mỗi vòng, điền đủ, rồi tiếp tục trong phạm vi đã được cấp. Nếu đang đo baseline, nói rõ điều đó và để mức cải thiện là chưa biết.

```markdown
## LOOP <N> — <MVP>
- Vấn đề và bằng chứng …
- Người dùng bị ảnh hưởng …
- Giả thuyết nguyên nhân gốc …
- MVP dự kiến và hướng triển khai …
- Mức cải thiện kỳ vọng và căn cứ …
- Dataset và đối chứng …
- Cách kiểm chứng …
- Các ràng buộc phải giữ …
- Ngân sách …
- Điều kiện dừng …
```

Đăng ký trước biến duy nhất, đối chứng, B0, B*, workload, dataset, nhãn chuẩn, model, cấu hình và [quy tắc đo](./BENCHMARK.md). Khóa metric chính, phụ, hiệu ứng tối thiểu, biên không suy giảm, lý do chọn mẫu, số lần lặp, bất định, nghĩa vụ, chi phí, điều kiện dừng và rollback. Đổi nội dung sau khi xem C phải đăng ký ID mới, lưu kết quả cũ là khám phá và xác nhận lại độc lập.

## Chọn chiều theo phạm vi

Lập danh sách nghĩa vụ trước khi giao model. Ghi ID, chiều, phạm vi, nguồn có thẩm quyền, bắt buộc hay tùy chọn, tính áp dụng, bằng chứng cần, lý do, trạng thái ban đầu `NOT_RUN` và tham chiếu. Với mỗi thay đổi, xét các nhóm sau.

- Hành vi nghiệp vụ, toàn vẹn dữ liệu, giao dịch, đồng thời, quyền riêng tư.
- Kiến trúc, tương thích API và hợp đồng, độ tin cậy, hiệu năng, khả năng quan sát và sẵn sàng vận hành.
- Mức đầy đủ của test, bảo trì, trải nghiệm lập trình viên và người dùng.
- An toàn chỉ trong phạm vi phòng vệ, yêu cầu đã duyệt, bằng chứng kiểm soát và đánh giá độc lập. Không dò lỗ hổng, thử tấn công, phát triển khai thác hay thay thế đánh giá chuyên môn. Nếu cần Daybreak, ghi `DEFERRED_DAYBREAK` và làm phần độc lập khác.

Ví dụ, sửa thứ tự ghi giao dịch cần kiểm tra bất biến sau lỗi giữa hai lần ghi. Một cạnh trên đồ thị cho thấy nơi có thể bị ảnh hưởng. Cần kết quả kiểm tra trạng thái dữ liệu để xác nhận bất biến. Giữ nguyên mẫu số, lưu lý do và thẩm quyền cho từng loại trừ. Bỏ qua hoặc chưa rõ tính áp dụng không được tính đạt. Nghĩa vụ bắt buộc còn thiếu sẽ chặn phát hành.

## Sau vòng

Giữ bằng chứng âm, ghi kết quả và bước tiếp theo. Cứ 5 vòng, xem lợi ích biên, quá khớp, độ phức tạp, giá trị thực tế, bước có thể bỏ và danh sách cơ hội để đổi hướng. Cứ 10 vòng, thêm báo cáo tiến hóa sản phẩm gồm chất lượng tích lũy, chi phí, hiệu năng, khả năng mới, phần phức tạp đã bỏ, số KEEP/DISCARD/INCONCLUSIVE, giới hạn còn lại và hướng nghiên cứu. Chỉ tổng hợp các phép đo tương thích. Ghi rõ nhóm không thể so sánh.
