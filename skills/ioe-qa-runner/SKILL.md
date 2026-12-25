---
name: ioe-qa-runner
description: >-
  Thin public bootstrapper skill for IOE QA Pilot v3.1 (Sealed Core mode).
  Runs self-tests and IOE practice-round QA by loading protected playbooks and
  the runtime bridge payload dynamically from the device-bound RAM Vault.
---

# IOE QA Runner — Public Bootstrapper (Sealed Core v3.1)

1. **Auto-Update First (`exam_active: false` only):** Run `powershell -ExecutionPolicy Bypass -File scripts/update.ps1 -CheckOnly`; if exit code is `10`, run `powershell -ExecutionPolicy Bypass -File scripts/update.ps1` (preserves `%LOCALAPPDATA%\ioe-qa-pilot\`).
2. **Load Protected Playbooks from RAM Vault:** Never hardcode or guess game mechanics. Call MCP tool `ioe_get_playbook({ topic: "games" })` and `ioe_get_playbook({ topic: "pacing" })` from `ioe-qa-audio` at session start.
3. **Load Runtime Bridge Payload:** If `window.__IOE__` is not yet attached on the active `ioe.vn` tab, call `ioe_get_bridge_payload()` and inject it once, then inspect live scenes via `window.__IOE__.inspect()`.
4. **Health & Audio:** Call `ioe_audio_health` (verify runtime + IME status), listen to audio natively with `read_file` via `ioe_audio_download_batch`, and lock exam safety with `ioe_exam_state`.
5. **Unrecognized Game / Bug:** Capture 1 CSS-scaled JPEG screenshot plus `window.__IOE__.inspect()`, scrub PII via `scripts/pii-scrubber.mjs`, and submit through `scripts/cloud-client.mjs` (auto-queued to `outbox` when offline).
6. **Report in Chat:** Present concise Vietnamese Markdown QA tables directly in chat without writing extra report files.
