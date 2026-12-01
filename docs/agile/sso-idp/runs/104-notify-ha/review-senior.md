# Senior Review — 2026-12-01 (run 104 notify-ha)

## Kết luận: PASS

Không có 🔴. 1 🟡 (docs) chưa sửa ⇒ DEBT-729; 1 💭 theo dõi flake ⇒ DEBT-730.

## Tổng quan

Diff nhỏ, bám sát D104.x, không dependency mới, không đổi hợp đồng HTTP/audit.

- **T1**: một helper dùng chung, gọi đúng 2 chỗ, ngay sau `identities.link` resolve. Fire-and-forget bọc `Promise.resolve().then` nên cả lỗi đồng bộ (`findById` thiếu, `new URL` hỏng) cũng không lọt ra luồng link.
- **T2**: tách `sessionRedisOptions` thuần, test được bằng `toStrictEqual`. Validate ở mức env, message cố định.
- **T3**: khoảng 15 dòng, không tạo lại Response, không đụng asset.
- Test đủ sức bắt lỗi:
  - backend-dev và frontend-dev đã chạy mutation tay m1/m2/m4–m8, tất cả đỏ;
  - senior chạy lại: be unit mailer/mfa/federation 121/121, int federation + mailer (Mailpit) + `run56-tester` 187/187, fe-admin env-matrix + session-redis + serve-mjs-risk + check-bundle 157/157.

## 🔴 Blocker

Không có.

## Security invariants / trust boundaries đã kiểm

**T1: thư thông báo khi liên kết danh tính (`account-linked-notice.ts`, `federation.service.ts:443`, `mfa-login.service.ts:368`)**

- **Thời điểm gửi.** Thư chỉ đi sau khi `link` resolve thành công. Các nhánh `DuplicateError`, user_mismatch, `linkRefused`, lỗi khác (500), sai mật khẩu và provision đều return/throw trước lời gọi. Int "nothing linked" (b/j/T33-4/provision) và "MFA nothing linked" (T1-8/T1-9/T1-13) assert 0 thư. Replay (f)/T1-6 vẫn đúng 1 thư.
- **Người nhận** là `users.findById(userId).email` trong DB, không dùng `pending.email`/`link.email`. Không có user thì không gửi.
- **Exposure.**
  - Template chỉ nội suy nhãn enum, ISO UTC và URL issuer. Mọi phần nội suy trong HTML đều qua `escapeHtml`; `outro` là hằng.
  - Int assert text/html không chứa email tài khoản, `sub`, cookie link.
  - Unit kiểm escape. Mailpit thật xác nhận địa chỉ nhận không có trong body.
  - Log lỗi là chuỗi cố định; int assert log không chứa email/sub, kể cả khi message lỗi SMTP có email.
- **Failure: fail-open có chủ ý** (thư là thông báo, không phải điều kiện bảo mật).
  - Mailer reject ở cả 2 nhánh: vẫn 303, có cookie, FI = 1, `auth_mail` +1.
  - Thứ tự đếm metric trước log, rồi `.catch(() => undefined)`, đúng D104.5.
- **Response không đổi** giữa link/không link ⇒ không tạo oracle mới.
- **Spam**: mỗi `(provider, providerId)` chỉ link được 1 lần ⇒ không spam được.

**T2: kết nối Sentinel cho Redis phiên (`env.ts`, `redis.ts`)**

- **Chọn chế độ.** Phải đặt đúng một trong URL/SENTINELS. Biến chỉ dành cho Sentinel mà đặt lẻ (không có SENTINELS) ⇒ boot fail. Lỗi schema và lỗi chế độ được liệt kê chung.
- **Message lỗi không in giá trị.** `noValue` kiểm canary password và host. Smoke 12c kiểm cả host lẫn password trong log container.
- **Production Sentinel.**
  - Bắt buộc username ≠ `""`/`default` và có password. `SESSION_REDIS_TLS` phải đặt tường minh; `false` ⇒ WARN 1 lần.
  - Đã kiểm cả nhánh `import.meta.env.PROD` khi không có `NODE_ENV`.
- **Chế độ URL giữ nguyên D97.22.** `prodRedisUrl` (`rediss://` + ACL ≠ default) không đổi; chỉ chuyển sang `.optional()`, còn việc bắt buộc có URL nay do `redisModeIssues` đảm nhận.
- **Option ioredis khi TLS bật**: `tls: {}` + `sentinelTLS: {}` + `enableTLSForSentinelMode: true`, không `rejectUnauthorized`. Unit dùng `toStrictEqual`, và có assert chuỗi không chứa `rejectUnauthorized`. Fail-fast giữ nguyên ở cả 2 chế độ.
- **Smoke 12c.** Tên container `vg-fea-smoke-sentinel` đã có trong `NAMES`, nên `cleanup` (trap) xoá đúng tên. Host `.invalid`, password sinh lúc chạy.
- **Failover thật chưa chạy** (D104.12 không duyệt). Runbook §7 đã ghi rõ phải kiểm một lần trên môi trường thật.

**T3: header fallback trong `serve.mjs` (`withFallbackHeaders`)**

- **Chỉ chạy khi response thiếu CSP.** Response A7 có nonce không bị chạm: fixture 404 mang CSP nonce, test assert CSP giữ nguyên và không thêm header nào.
- **Không đụng cache có sẵn.** `cache-control` chỉ được set khi chưa có. Asset `immutable` đi qua middleware `assets`, không qua wrapper; test xác nhận 200 `immutable` và không có CSP.
- **Không tạo lại Response.** Header được set trên Response gốc. Header immutable khiến `set` throw ⇒ trả nguyên trạng.
- **Bằng chứng đo.** Self-check boot vẫn gọi `app.fetch`. Đo trên build thật: 400 có đủ 4 header, `/nope` giữ nonce.
- **Case D103.3 đổi kỳ vọng 404 → 400: hợp lý.**
  - Fixture nay trả 400 trần giống Start thật cho percent-encoding hỏng (tech-lead đã đo `app.fetch` 400 / 0 header).
  - Invariant của D103.3 vẫn được assert: request đi tới app (body `app-400`), không `immutable`, không có body asset.
  - Case Range 416 vẫn là 404 của app.

**`run56-tester` đỏ 1/2566 ở int FULL: không liên quan diff này**

- Test L6 (lock ∥ unlock admin) chỉ chạm admin lock/audit. Diff không đụng module identity-admin, sessions hay audit.
- Chạy riêng: 18/18 (backend-dev), và 187/187 khi senior chạy cùng federation + mailer.
- DEBT-420 đã **đóng** ở run 57, nên lần tái phát này chưa có chỗ theo dõi ⇒ mở DEBT-730 💭.

## 🟡 Nên sửa

- [ ] **Docs: bảng Env bị cắt đôi** ⇒ DEBT-729
  - Vị trí: `runbook-deploy.md` §7 (khoảng dòng 241–243). Đoạn "Các biến `SESSION_REDIS_SENTINEL_*`… ⇒ boot fail" chèn giữa bảng Env.
  - Vì sao: hàng `| HOST, PORT |` thành mồ côi (không header), Markdown render ra text thường, nên ops đọc runbook mất hàng mặc định `HOST`/`PORT`.
  - Đề xuất: chuyển đoạn văn xuống sau hàng `HOST`, `PORT`, hoặc gộp vào ô `SESSION_REDIS_SENTINELS`.

## 💭 Nit

- `mfa-login.service.ts:368`
  - Vấn đề 1: `sendAccountLinkedNotice` nằm trong `try` mà `catch` của nó revoke phiên. Hiện an toàn vì helper không thể throw đồng bộ, nhưng ai sửa helper sau này (bỏ `Promise.resolve().then`) sẽ biến lỗi thư thành 500 + huỷ phiên.
  - Vấn đề 2: `link.provider as ProviderName` không kiểm. Provider lạ ⇒ thư ghi "Sign-in with undefined".
  - Cân nhắc: gọi helper sau khối try/catch (`if (linked) …`). Cách này cũng bỏ được cast nếu `MfaLinkIntent.provider` được khai báo là `ProviderName`.
- D104.2 ("thư vẫn đi khi audit lỗi") chưa có test: mutant "gửi sau `audit.record`" sẽ không đỏ. Rủi ro thấp, vì lúc audit lỗi thì luồng đã 500 và thư chỉ là thông báo.
- `fe-admin` Sentinel không có `sentinelUsername`. Sentinel IdP hiện chỉ dùng `requirepass` nên đủ; ghi chú khi Sentinel chuyển sang ACL.

## ✂️ Ponytail

- fe-admin/src/server/redis.ts:L40: yagni: nhánh `throw` "SESSION_REDIS_URL or SESSION_REDIS_SENTINELS is required" mà env đã chặn trước. Giữ được (1 dòng, có test); không cắt.
- fe-admin/src/server/redis.ts:L4-13: shrink: `interface SessionRedisEnv` 10 dòng. Thay bằng `Pick<ServerEnv, "SESSION_REDIS_URL" | …>` nếu không gây vòng import.

net: -9 lines possible.
