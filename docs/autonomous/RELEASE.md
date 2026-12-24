# Phát hành và phục hồi

## Từ phép đo đến B*

Đây là nghĩa vụ vận hành. Tra [lệnh và giới hạn thực thi](./CONTROLLER.md) trước khi làm. Nếu thiếu khả năng xác minh bắt buộc, dừng phát hành. Không tự cấp quyền từ lời model, tệp có tên hợp lệ hoặc cờ boolean.

| Mốc | Chứng cứ phải kiểm tra | Nếu thiếu hoặc thay đổi |
|---|---|---|
| Khởi tạo | Người có thẩm quyền phê duyệt bản tin cậy, ghi B0 cố định và B* hiện hành. | Không dùng mô phỏng để đặt baseline sản phẩm. |
| G01–G06 | Hợp đồng khóa, B* hiện tại, nội dung C, tập ca và revision, ground truth, model và cấu hình. | Đổi hợp đồng thì lập thử nghiệm mới. Đổi C thì đo lại phần bị ảnh hưởng. |
| G07–G10 | Test offline, A/B Luna thật, nhãn độc lập có nguồn, đủ nghĩa vụ bắt buộc từ kế hoạch đã khóa. | Giữ riêng trạng thái assurance. Kiểm tra nguồn và tính độc lập ngoài digest. |
| G11–G15 | Guardrail, mục tiêu chính, chất lượng mẫu, lỗi và retry, hạn mức và usage. | Giữ cả kết quả âm và không chắc chắn. Không nâng KEEP thành quyền phát hành. |
| G16–G18 | Báo cáo trước/sau khớp phép đo, toàn bộ bằng chứng còn mới. | Đối chiếu lại artifact, không chấp nhận chỉ có tiêu đề. |
| G19–G20 | Quyền rõ ràng cho nội dung, phạm vi tệp, kho và nhánh đích. Đối chiếu lại gate và index ngay trước commit, commit với C và cha, bằng chứng và đích ngay trước push. | Sai bất kỳ ràng buộc nào thì dừng, không sửa index của người dùng. |
| Sau push | Lưu receipt, đọc SHA nhánh đích độc lập, đối chiếu commit được phép, kiểm tra lại B* dưới khóa trước khi cập nhật. | Không nâng B* nếu thiếu receipt, sai SHA, kết quả chưa rõ hoặc B* đã đổi. |

Phân biệt kiểm tra tư vấn với thao tác qua controller có chặn. Hook local tùy chọn và bảo vệ nhánh phía remote do chủ kho cấu hình riêng. Lệnh Git bên ngoài controller có thể bỏ qua kiểm tra local. Dùng bản controller và nguồn tin cậy đã được người vận hành xem xét, tách khỏi nội dung đang thử. Digest chứng minh khớp tham chiếu được giữ, không chứng minh nguồn gốc, tính đầy đủ hay trung thực.

## Báo cáo

Trước commit và push, tạo báo cáo tiếng Việt về vấn đề, căn nguyên, giả thuyết, giá trị, thay đổi, môi trường, dữ liệu, nhãn, chất lượng và hiệu suất cho B0, B* trước vòng và C. Ghi sai khác tuyệt đối, tương đối, điểm phần trăm cho tỷ lệ, guardrail, lệnh tái hiện, kết quả test, nguồn và UI nếu liên quan. Nêu hồi quy, bất định, tích lũy, lý do quyết định, điều kiện phát hành và MVP kế tiếp. Mẫu số bằng 0 ghi N/A cho phép chia, dữ liệu lệch ghi NOT_COMPARABLE, chưa đo ghi NOT_MEASURED kèm lý do. Thiếu metric bắt buộc chặn phát hành. Người điều phối gửi và kiểm tra việc giao báo cáo riêng.

## Khi bị gián đoạn

1. Dừng ghi nếu chưa xác minh chủ sở hữu. Đọc checkpoint, đối chiếu phiên bản, hợp đồng, B*, C, digest và lịch sử. Không xóa khóa khi chưa loại trừ tiến trình đang hoạt động. Không tự sửa hồ sơ để làm khớp.
2. Dùng lại bước hoàn thành còn hợp lệ. Giữ riêng ngân sách đã đặt trước, đã tiêu, còn lại và chưa rõ. Đối soát request với receipt trước khi giải phóng phần đặt trước. Không lặp inference trả phí khi chi phí chưa rõ.
3. Nếu commit hoặc push có thể đã xảy ra, kiểm tra HEAD, cha, tree, receipt và nhánh remote trước hành động khác. Không tự push lại, không force push. Nếu không thể xác nhận thì giữ trạng thái cần xử lý, bảo toàn B* và xin đối soát độc lập.
4. Khi dừng thử, giữ B* làm đối chứng. Ngừng dùng C, giữ bằng chứng và thực hiện rollback đã đăng ký trong vùng cô lập. Thay đổi đã công bố cần quy trình hoàn tác được duyệt riêng.

## Dọn tài nguyên

Tách thư mục tạm theo ID. Ghi chủ sở hữu, đường dẫn thực, worktree, tiến trình, artifact, thời hạn giữ và phụ thuộc tái hiện. Lưu bằng chứng dài hạn ở vùng bền vững ngoài Git và ngoài Temp. Xem dry-run trước. Chỉ xóa tài nguyên do vòng quản lý khi đã chứng minh hết sử dụng, hết hạn giữ và không còn phụ thuộc. Nếu không rõ chủ, còn hoạt động, có liên kết ra ngoài hoặc còn cần bằng chứng thì giữ lại. Không dọn toàn bộ Temp, kho người dùng hay dữ liệu ngoài phạm vi.
