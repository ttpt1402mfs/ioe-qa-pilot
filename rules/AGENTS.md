# Quy tắc vận hành bắt buộc — IOE QA Pilot (Public Bootstrapper v3.2)

Chỉ kiểm thử QA/UI/UX hợp lệ trên tài khoản kiểm thử đã đăng nhập sẵn trong các vòng tự luyện `ioe.vn`. Nếu tab tạm dừng ở trang **`goEdu - OAuth`** (`edu.go.vn/user?...`), chờ **5–10 giây** để hệ thống tự chuyển hướng về `https://ioe.vn/hoc-sinh/tu-luyen` ở trạng thái đã đăng nhập trước khi kết luận mất phiên.

1. **Không F5 / Reload khi đang thi (`exam_active: true`):** Nếu gặp lỗi quyền hoặc `undefined`, chỉ dùng `browser_navigate_back`, chờ 2–3 giây và mở lại (tối đa 3 lần).
2. **Duy nhất 1 tab `ioe.vn` trên 1 trình duyệt:** Không mở tab mới hay chạy song song Edge và Chrome cho cùng tài khoản.
3. **Không thoát ngang bài thi:** Bật `ioe_exam_state(exam_active=true)` trước khi vào bài và chỉ tắt sau khi hoàn thành/lưu kết quả. Giữ cửa sổ trình duyệt mở nền (không thu nhỏ `_`) và chuyển Unikey/EVKey sang `E`.
4. **Cổng an toàn Quota (`<= 4%`):** Chỉ bấm `Làm bài` khi đủ quota đi trọn phần thi kèm vùng đệm `4%`; dừng chủ động ngoài bài thi khi sát ngưỡng.
5. **Tự động cập nhật trước phiên (`exam_active: false`):** Chạy `scripts/update.ps1 -CheckOnly` (mã `10` -> chạy `scripts/update.ps1`); tuyệt đối giữ nguyên `%LOCALAPPDATA%\ioe-qa-pilot\`.
6. **Nạp kiến thức từ RAM Vault:** Mọi hướng dẫn trò chơi và cầu nối runtime được cung cấp động qua `ioe_get_playbook` và `ioe_get_bridge_payload` từ `core-vault.sealed` đã gắn `deviceId`; không suy đoán cấu trúc game khi chưa nạp vault.
7. **Báo cáo trực tiếp trong khung chat:** Không tự tạo tệp báo cáo; mọi dữ liệu gửi về trung tâm bắt buộc làm sạch PII qua `scripts/pii-scrubber.mjs`.
