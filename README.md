# IOE QA Pilot (`ioe-qa-pilot` v3.1)

Plugin Antigravity gọn nhẹ dành cho Windows 10/11, hỗ trợ **kiểm thử QA/UI/UX hợp lệ** các vòng tự luyện IOE (`https://ioe.vn/hoc-sinh/tu-luyen`) trên tài khoản kiểm thử đã đăng nhập sẵn — không cần biết lập trình, không cần đăng nhập GitHub.

---

## Điểm nổi bật (v3.1)

- **Chạy nền không chiếm chuột & Tự dò đúng Profile Edge/Chrome:** Kết nối trực tiếp vào tab Microsoft Edge hoặc Google Chrome qua **Playwright Extension** chính chủ (`--background`, `--no-webmcp`, không tự đóng tab khi ngắt). Trình khởi chạy tự đọc danh sách Profile trên máy để gắn đúng hồ sơ đang bật tiện ích.
- **Cài đặt siêu gọn + Kích hoạt bằng mã 8 ký tự (Không cần đăng nhập GitHub):** Máy mới chỉ cần tải khung cài đặt từ kho này và nhập **mã kích hoạt 8 ký tự** (dùng 1 lần, hiệu lực 15 phút do quản trị viên cấp) để nhận phần lõi được mã hóa gắn cứng theo thiết bị.
- **Tự động kiểm tra & cập nhật mới nhất trước mỗi lần chạy (`scripts/update.ps1`):** Tự đồng bộ bản mới nhất kèm kiểm tra toàn vẹn SHA-256 và khôi phục tự động nếu lỗi mạng; **tuyệt đối giữ nguyên** dữ liệu cục bộ tại `%LOCALAPPDATA%\ioe-qa-pilot\` (`runtime.json`, `extensionToken`, khóa thiết bị, `state.json`).
- **Tối ưu siêu nhẹ cho máy yếu (4 GB – 8 GB RAM):** Sử dụng chế độ nghe trực tiếp **Native Audio (`read_file`)** của Antigravity cho bài nghe `.mp3`/`.wav` (**0% CPU**, không cần cài Whisper hay mô hình nặng).
- **Bảo vệ tuyệt đối theo 3 luật IOE & Cổng an toàn Quota (`<= 4%`):** Hook an toàn tự động chặn F5/Reload, mở thêm tab mới, đóng tab hoặc rời `*.ioe.vn` khi đang làm bài; agent tự dừng sạch ngoài bài thi khi quota gần cạn để không bỏ dở bài.

---

## Phạm vi kiểm thử hỗ trợ

Plugin hỗ trợ kiểm thử tự động các dạng bài phổ biến trong 4 bài thi bắt buộc của các vòng tự luyện IOE (bỏ qua Bài số 5 tự chọn AI Speaking):

- Trắc nghiệm 4 lựa chọn (ngữ pháp, từ vựng, phát âm, nghe hiểu).
- Đọc hiểu đoạn văn dài (trắc nghiệm & Đúng/Sai).
- Nghe hiểu (nghe chọn Đúng/Sai, nghe điền từ).
- Điền từ / viết lại câu nhiều chỗ trống (có cơ chế tự phát hiện và sửa lỗi gõ dấu Unikey/EVKey).
- Ghép cặp từ–tranh và từ–từ.
- Sắp xếp từ/cụm từ thành câu hoàn chỉnh.

*(Phần lõi xử lý trò chơi và tài liệu hướng dẫn chi tiết được cấp riêng cho thiết bị đã kích hoạt thông qua máy chủ xác thực và không lưu công khai tại kho này.)*

---

## Chi tiết Nhịp làm bài học sinh & Mức độ làm đúng

### 1. Bốn hồ sơ nhịp làm bài (`pacing_profile`)

| Hồ sơ nhịp | Tên gọi khác | Tốc độ đọc `V_read` | Nhịp thao tác thực tế | Phù hợp khi |
| :--- | :--- | :---: | :--- | :--- |
| **`giỏi`** | `nhanh` | `180` từ/phút | Đọc nhanh, nghỉ ~0.5–0.9s/câu, phản xạ dứt khoát | Chạy kiểm thử nhanh nhiều vòng liên tiếp |
| **`khá`** *(mặc định)* | — | `135` từ/phút | Cân bằng tự nhiên, nghỉ ~1.1–2.2s/câu, gõ từng phím tự nhiên | Mô phỏng học sinh phổ thông tiêu chuẩn |
| **`trung bình`** | `trung_binh` | `100` từ/phút | Đọc kỹ câu hỏi và phương án, chờ dài hơn ở bài đọc hiểu / điền từ | Kiểm thử độ ổn định phiên dài và đồng hồ đếm ngược |
| **`chậm`** | `cham` | `75` từ/phút | Suy nghĩ lâu, tiếp cận ngưỡng cảnh báo thời gian | Kiểm thử tình huống sát giờ & cơ chế tự tăng tốc Vùng Vàng/Đỏ |

### 2. Cơ chế điều tốc thích ứng 3 vùng & Sai chủ đích có kiểm soát

- **Vùng Xanh** (`T_left / T_total > 40%` và `>= 18s/câu`): Giữ đúng nhịp theo hồ sơ + kiểm chứng hoạt ảnh đầy đủ.
- **Vùng Vàng** (`20%–40%` hoặc `12–18s/câu`): Rút khoảng dừng xuống `1.0–2.0s/câu`, gõ nhanh hơn.
- **Vùng Đỏ** (`< 20%` hoặc `< 12s/câu`): Độ trễ `0s`, tự động tắt sai chủ đích để đảm bảo nộp bài đúng 100% trước `00:00`.
- **Sàn an toàn cứng `>= 80%` mỗi phần** cho mọi mức sai chủ đích (`0%`, `10%`, tối đa `20%`) để luôn vượt ngưỡng qua vòng `>= 75%` của IOE.

---

## Cài đặt 1 bước & Kích hoạt trên máy Windows mới (Không cần biết code)

1. **Lấy mã kích hoạt 8 ký tự** từ quản trị viên (mã dùng 1 lần, có hiệu lực trong **15 phút** kể từ lúc tạo).
2. Mở **Antigravity**, dán đúng 1 câu sau vào khung chat:

> **Hãy cài đặt plugin này giúp mình theo hướng dẫn trong `AGENT_SETUP.md`: https://github.com/ttpt1402mfs/ioe-qa-pilot**

- Tài liệu cài đặt chi tiết cho AI Agent: **[AGENT_SETUP.md](./AGENT_SETUP.md)**

3. Sau khi cài và kích hoạt xong, hoàn tất 4 bước ngắn trên trình duyệt:
   1. Cài **Playwright Extension** (của Microsoft): https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm
   2. *(Làm 1 lần duy nhất)*: Sao chép `PLAYWRIGHT_MCP_EXTENSION_TOKEN=...` gửi cho Antigravity lưu cục bộ vào `%LOCALAPPDATA%\ioe-qa-pilot\runtime.json`.
   3. Mở `https://ioe.vn/hoc-sinh/tu-luyen` trên **duy nhất 1 tab** và đăng nhập sẵn tài khoản kiểm thử.
   4. **Khởi động lại Antigravity 1 lần**, rồi gõ `Tự kiểm tra kết nối IOE QA`.

<details>
<summary>Cài thủ công, kích hoạt thiết bị & tự động cập nhật bằng PowerShell</summary>

```powershell
# 1. Tải & cài đặt khung plugin
git clone https://github.com/ttpt1402mfs/ioe-qa-pilot.git "$env:USERPROFILE\ioe-qa-pilot"
Set-Location "$env:USERPROFILE\ioe-qa-pilot"
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\setup.ps1 -Browser msedge

# 2. Kích hoạt thiết bị (1 lần duy nhất bằng mã 8 ký tự do quản trị viên cấp)
node .\scripts\bootstrap.mjs --enroll <MA_8_KY_TU> --worker-url https://ioe-qa-pilot-worker.ttpt1402-mfs.workers.dev
node .\scripts\bootstrap.mjs --update

# 3. Tự động kiểm tra & cập nhật bản mới nhất trước mỗi phiên (chỉ chạy khi ngoài bài thi)
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\update.ps1 -CheckOnly
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\update.ps1
```

</details>

---

## Ưu tiên Microsoft Edge & Cách đổi sang Google Chrome

- **Mặc định khuyên dùng Microsoft Edge (`msedge`):** Nhẹ RAM trên máy 4 GB – 8 GB và tự dò chính xác Profile cài Playwright Extension.
- **Đổi sang Google Chrome (hoặc quay về Edge):**

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\.gemini\config\plugins\ioe-qa-pilot\scripts\switch-browser.ps1" -Browser chrome
```

1. **Đóng sạch tab `ioe.vn` trên trình duyệt cũ TRƯỚC** (tránh vi phạm luật 2 trình duyệt cùng tài khoản).
2. Bật **Playwright Extension** trên trình duyệt mới, khởi động lại Antigravity 1 lần rồi chạy `Tự kiểm tra kết nối IOE QA`.

---

## Các câu lệnh tiếng Việt dùng hàng ngày

| Mục đích | Câu lệnh mẫu |
| :--- | :--- |
| Tự kiểm tra kết nối trình duyệt & âm thanh | `Tự kiểm tra kết nối IOE QA` |
| Chạy tốc độ học sinh giỏi, đúng 100% | `Chạy kiểm thử IOE từ vòng 1 đến vòng 5 theo tốc độ học sinh giỏi, đúng tất cả câu` |
| Chạy nhịp học sinh khá mặc định | `Chạy kiểm thử IOE vòng hiện tại theo nhịp học sinh khá, tỷ lệ sai 0%` |
| Kiểm tra giao diện báo lỗi khi chọn sai | `Chạy kiểm thử vòng hiện tại theo nhịp học sinh khá, cố tình sai 10% ở câu khó để kiểm tra giao diện báo lỗi` |
| Kiểm tra & cập nhật bản mới nhất | `Kiểm tra cập nhật plugin ioe-qa-pilot bằng scripts/update.ps1` |

---

## 3 Lưu ý nhỏ để chạy mượt và không lỗi bài thi

1. **Giữ đúng 1 tab `ioe.vn` duy nhất:** Không mở song song 2 tab hoặc 2 trình duyệt cùng một tài khoản; tuyệt đối không bấm `F5` hay đóng tab khi đang trong phần thi.
2. **Không thu nhỏ (`_`) cửa sổ trình duyệt xuống Taskbar:** Để cửa sổ Edge/Chrome mở phía sau cửa sổ làm việc; tắt chặn quảng cáo / dịch tự động trên `ioe.vn`; thêm `ioe.vn` vào ngoại lệ **Sleeping Tabs** (Edge) hoặc **Memory Saver** (Chrome).
3. **Tắt gõ dấu tiếng Việt khi làm bài:** Chuyển **Unikey / EVKey** sang chế độ tiếng Anh (`E`) để tránh biến dạng từ tiếng Anh trong ô điền từ.

---

## Cam kết Quyền riêng tư & An toàn Kho mã nguồn

- **Phạm vi sử dụng hợp lệ:** Chỉ kiểm thử QA/UI/UX các vòng tự luyện trên tài khoản kiểm thử đã đăng nhập sẵn. Không vượt đăng nhập, không giải CAPTCHA, không can thiệp dữ liệu máy chủ.
- **Không rò rỉ dữ liệu cá nhân:** Toàn bộ cấu hình cục bộ (`runtime.json`, `extensionToken`, khóa thiết bị, `state.json`) nằm ngoài Git tại `%LOCALAPPDATA%\ioe-qa-pilot`; mọi báo cáo gửi về trung tâm đều tự động xóa sạch token, cookie và tên/ID học sinh trước khi gửi.
- **Chống copy trái phép giữa các máy:** Khóa thiết bị được bảo vệ bằng Windows DPAPI và gắn cứng với định danh phần cứng của máy đã kích hoạt — không thể copy thư mục cài đặt sang máy tính chưa được cấp phép để sử dụng.
