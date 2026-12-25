# AGENT_SETUP.md — Cài Đặt Tự Động IOE QA Pilot (Public Bootstrapper v3.1)

> **Dành cho AI Agent trên máy Windows 10/11 mới** (Antigravity chạy Gemini Helium Medium/High). Không cần đăng nhập GitHub.

## Bước 1 — Tải & Cài đặt khung Plugin
```powershell
$repoDir = Join-Path $env:USERPROFILE 'ioe-qa-pilot'
if (-not (Test-Path $repoDir)) {
  git clone https://github.com/ttpt1402mfs/ioe-qa-pilot.git $repoDir
}
powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $repoDir 'scripts\setup.ps1') -Browser msedge
```

## Bước 2 — Kích hoạt thiết bị bằng Mã mời 8 ký tự (1 lần duy nhất)
Xin chủ dự án mã kích hoạt 8 ký tự (hiệu lực 15 phút), sau đó chạy:
```powershell
node (Join-Path $repoDir 'scripts\bootstrap.mjs') --enroll <MA_8_KY_TU> --worker-url https://ioe-qa-pilot-worker.ttpt1402-mfs.workers.dev
node (Join-Path $repoDir 'scripts\bootstrap.mjs') --update
```
Lệnh trên tự sinh khóa Ed25519 bọc **Windows DPAPI** (%LOCALAPPDATA%\ioe-qa-pilot\device.key.dpapi) và tải két mã hóa **core-vault.sealed** gắn cứng vào deviceId của máy này.

## Bước 3 — Gắn Playwright Extension & Khởi động lại Antigravity
1. Cài **Playwright Extension** trên Microsoft Edge (hoặc Chrome): https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm
2. Lấy PLAYWRIGHT_MCP_EXTENSION_TOKEN (1 lần duy nhất) và lưu vào %LOCALAPPDATA%\ioe-qa-pilot\runtime.json.
3. Mở đúng **1 tab** https://ioe.vn/hoc-sinh/tu-luyen đã đăng nhập sẵn (không thu nhỏ _ cửa sổ, tắt AdBlock/dịch tự động).
4. Khởi động lại Antigravity 1 lần, sau đó chạy: **Tự kiểm tra kết nối IOE QA**.

## Bước 4 — Tự động cập nhật trước mỗi lần chạy (exam_active: false)
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $repoDir 'scripts\update.ps1') -CheckOnly
# Nếu mã thoát là 10 (có bản mới):
powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $repoDir 'scripts\update.ps1')
```
