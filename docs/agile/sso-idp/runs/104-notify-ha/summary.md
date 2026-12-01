# Summary — DEBT-719 + DEBT-701 + DEBT-724 (M8, bảo mật tài khoản & vận hành) — ✅ PASS 3/3
- Phạm vi: T1 thư báo chủ tài khoản khi gắn danh tính federation mới (nhánh thường + nhánh MFA); T2 fe-admin session Redis qua Sentinel; T3 header A7 (CSP/nosniff/no-store/no-referrer) cho response 400 trần của Start.
- Commit: `867ee19` (code, CI #91 9/9 xanh), docs close riêng.
- T1: gửi đúng sau `identities.link` thành công, tới email hiện tại trong DB, fire-and-forget (`Promise.resolve().then`, lỗi ⇒ `auth_mail` + log cố định, không đổi kết quả link); không gửi khi trùng/khác user/replay/provision; thư không chứa email/sub/IP/UA/token, escape HTML.
- T2: env `SESSION_REDIS_SENTINELS`/`_SENTINEL_MASTER`/`_SENTINEL_PASSWORD`/`_USERNAME`/`_PASSWORD`/`_DB`/`_TLS`, đúng một trong URL|Sentinel; production bắt buộc ACL ≠ `default` + password + `_TLS` tường minh (`false` ⇒ WARN); `tls`+`sentinelTLS`+`enableTLSForSentinelMode`; runbook-deploy §7. Failover thật CHƯA chạy (D104.12 không duyệt — harness tạo container).
- T3: `serve.mjs` bọc `app.fetch`, chỉ thêm header khi thiếu CSP (không đụng CSP nonce/asset `immutable`, không tạo lại Response).
- Gate: be 1369, fe-admin 1716, fe-sso-test 269, image smoke fe-admin 20/20, int 2566, E2E 56, X3 42, pentest on/off must 272/272, mutations 7/7, mutation tay 9/9 đỏ.
- Đóng: DEBT-719, DEBT-701, DEBT-724, DEBT-729. Mở: DEBT-726 💭, DEBT-727 🟡 (không có cách gỡ liên kết federation — chờ người dùng chốt), DEBT-728 💭, DEBT-730 💭 (`run56-tester` L6 flake).
- ⚠ Deploy: build lại image be + fe-admin; fe-admin env Redis: giữ `SESSION_REDIS_URL` hoặc chuyển sang bộ biến Sentinel (không đặt cả hai ⇒ boot fail).
