# Tech Lead Review — 2026-12-01 (run 104 notify-ha)

## Kết luận: PASS

- Làm cả 3 task. Quyết định D104.1–D104.17 ở cuối `tasks.md`.
- **T1**: gửi thư ngay sau khi `identities.link` ghi FI thành công, qua một helper dùng chung. Đếm lỗi vào `auth_mail`. Người nhận là email trong DB. Nội dung là chuỗi cố định, nhãn provider lấy từ enum đóng.
- **T2**: thêm các biến `SESSION_REDIS_SENTINELS…`. Phải đặt đúng một trong hai chế độ (URL hoặc Sentinel). Chế độ Sentinel ở production bắt buộc có user ACL và phải đặt `SESSION_REDIS_TLS` tường minh. Test failover thật chạy trên harness `vg-b73c-*` có sẵn, **cần orchestrator duyệt** vì harness tạo container tạm.
- **T3**: làm, chỉ cần khoảng 10 dòng trong `serve.mjs`. Đã đo và xác nhận bọc `app.fetch` đủ để sửa.

## Kiến trúc đề xuất (nếu cần điều chỉnh)

Không đổi kiến trúc. T1 nằm trong module BE hiện có (inject `MAILER` là `@Global`). T2 chỉ sửa cấu hình client trong `fe-admin/src/server/redis.ts` và `env.ts`. T3 chỉ sửa `serve.mjs`.

## Bằng chứng khảo sát

### T1 (mailer, `ACCOUNT_LINKED`)
- `ACCOUNT_LINKED` được ghi đúng 2 chỗ: `federation.service.ts:443` (nhánh không MFA, sau `identities.link` ở dòng 428) và `mfa-login.service.ts:412` (sau `identities.link` ở dòng 364, khi `linked`).
- `identities.link` còn được gọi ở `federation.service.ts:594`, nhưng đó là `provision`: user mới trong transaction, không phải gắn vào tài khoản đã có ⇒ không gửi thư.
- Mẫu gửi hiện có:
  - `issueToken` (`authentication.service.ts:735-744`): `void send().catch(() => { observeBackgroundWriteFailure('auth_mail'); log }).catch(() => undefined)`.
  - Các thư báo đổi mật khẩu/MFA (`sendPasswordChanged`, `mfa.controller.notify`, `notifyMfaReset`, `mfaLocked`) chỉ log, **không** đếm `auth_mail`. Task yêu cầu đếm cho thư mới; các thư cũ ghi thành DEBT-726.
- SMTP: `SmtpMailer` dùng pool 5 kết nối, `MAX_PENDING_MAIL = 200`. Vượt ngưỡng ⇒ `observeMailDropped('queue_full')` rồi reject, nên caller đếm `auth_mail`. Alert `auth_mail > 0 / 15m` (`ops/prometheus/alerts.yml:72`) vì vậy cũng bắt được lỗi thư báo. Chấp nhận được: tín hiệu thực chất là SMTP hỏng.
- `PROVIDER_LABELS` đang nằm ở `federation.controller.ts:49`; chuyển sang `providers.ts` để dùng chung. Provider là enum đóng `'google'|'github'`, nên không có input người dùng nào lọt vào thư. Vẫn giữ `escapeHtml` làm lớp phòng thủ thứ hai.
- `federation.int-spec.ts` đã có outbox `mails` (dòng 500), dùng để assert số thư và nội dung. Mailpit thật chỉ dùng ở `mailer.int-spec.ts`, nên thêm 1 case Mailpit cho template mới ở đó.
- **Gap phát hiện**: không có đường gỡ FI nào. Không có route user hay admin nào làm việc này, `ACCOUNT_UNLINKED` khai trong enum nhưng không dùng, và D102.1 đã loại trang `/account/identities`. Hệ quả: nếu kẻ tấn công biết mật khẩu và gắn Google của họ, người dùng đặt lại mật khẩu vẫn **không** gỡ được đường đăng nhập Google đó; admin chỉ có thể khoá tài khoản. Vì vậy thư (D104.4) hướng dẫn "liên hệ quản trị viên". Đã mở DEBT-727 🟡; **người dùng chốt** có làm gỡ liên kết (admin và/hoặc self-service) ở run sau hay không.

### Cổng security design (T1)
- **Tài sản**: quyền đăng nhập vào tài khoản qua provider. **Actor**: chủ tài khoản; kẻ tấn công biết mật khẩu (và mã MFA). **Trust boundary**: callback provider sang local login.
- **Invariant**: có FI mới gắn vào user đã có ⇔ đúng 1 thư tới email DB của user đó. Không link ⇒ 0 thư. Replay ⇒ không có thư thứ 2, vì `consumeLink`/DEL vé chỉ một bên thắng.
- **Abuse**:
  - Spam thư: muốn gửi thư phải link thành công, mà mỗi `(provider, providerId)` chỉ link được 1 lần, nên không thể spam.
  - Enumeration: thư chỉ gửi tới chủ tài khoản, response HTTP không đổi.
  - Injection: chỉ nội suy enum, ISO date và URL issuer, tất cả đều được escape.
- **Failure**: Mongo/SMTP lỗi hoặc hàng đợi đầy ⇒ fail-open có chủ ý. Link vẫn thành công vì thư chỉ là thông báo, không phải điều kiện bảo mật. Lỗi được đếm (`auth_mail`, `sso_mail_dropped_total`) và log không chứa PII.
- **Exposure**: thân thư không có email, sub, IP, UA, token. Log chỉ có thông điệp cố định. Audit không đổi.

### T2 (Redis fe-admin)
- `fe-admin/src/server/redis.ts`: `new Redis(url, {commandTimeout:1000, maxRetriesPerRequest:1, enableOfflineQueue:false})`.
- `env.ts`: production bắt buộc `rediss://` + user ACL ≠ `default` (D97.22).
- **BE Sentinel không dùng TLS**: `buildRedisOptions` không có `tls`/`enableTLSForSentinelMode`, runbook-deploy §10 ghi "Không TLS tới Redis/Sentinel ⇒ chỉ mạng nội bộ", và `ops/compose/prod.example.yml` cũng không có TLS. Nếu bắt TLS cho Sentinel fe-admin thì không thể dùng chung Sentinel của IdP như đang deploy, mà đó lại chính là mục đích của DEBT-701. Nếu luôn plaintext thì lại âm thầm nới D97.22.
  - Quyết định D104.9: production phải đặt `SESSION_REDIS_TLS` **tường minh**. `false` cho boot kèm WARN.
  - Rủi ro tăng thêm nhỏ: blob `fea:*` đã mã hoá AES-GCM và key là HMAC; IdP đang chạy plaintext trên cùng mạng với dữ liệu nhạy hơn nhiều.
  - Mật khẩu ACL đi plaintext khi `false`, giống IdP.
- ioredis 6.0.0 (cùng bản ở be và fe-admin), `built/connectors/SentinelConnector/index.js`:
  - dòng 88–90: `enableTLSForSentinelMode && tls` ⇒ `tls.connect(resolved + tls)` tới master;
  - dòng 185: kết nối tới sentinel dùng `tls: this.options.sentinelTLS`.
  - Vì vậy TLS đầy đủ cần cả 3 option (D104.10).
- Harness `be/scripts/sentinel-test-env.sh`: CI chạy ở `.github/workflows/ci.yml:177-185`. Không password, không TLS, chỉ cổng loopback. `docker ps -a --filter name=vg-b73c` lúc fold: rỗng. Harness thiếu ACL/TLS nên test thật chỉ chứng minh failover với đúng option fe-admin, đặc biệt `enableOfflineQueue:false`: BE dùng offline queue mặc định, nên test BE không thay được. TLS/ACL được phủ bằng unit option + `ACL DRYRUN` runbook (DEBT-702).
- **Fail semantics**:
  - Đang failover hoặc mọi sentinel không tới được ⇒ lệnh reject nhanh ⇒ 503 theo request, như chế độ URL.
  - `/healthz` vẫn 200 (liveness).
  - Không có fallback memory.
  - Env sai ⇒ boot fail (exit 1) qua self-check có sẵn.

### T3 (400 trần)
Probe (`node` import `dist/server/server.js`, gọi `app.fetch`, env giả không bí mật):

```
/khac/%E0%A4%A   400 []
/assets/%E0%A4%A 400 []
/healthz / /nope  … 8 header A7 (cache-control, content-security-policy, …, x-frame-options)
headers.set trên response 400 ⇒ mutable; body ""
```

- 400 sinh **trong** `app.fetch`, trước `withSecurityHeaders`. Bọc `app.fetch` là đủ, không cần đụng srvx.
- Asset tĩnh không đi qua lớp bọc này. Response đã có CSP không bị chạm. Không tạo lại `Response(body)` (bài học run 92).
- Lý do làm thay vì đóng: chi phí khoảng 10 dòng, và lớp A7 trở thành bất biến "mọi response app đều có CSP/nosniff", dễ kiểm hơn so với một ngoại lệ phải ghi nhớ.

## Điểm mạnh

- Task nhỏ, tách bạch, không dependency mới, không đổi hợp đồng HTTP/audit.
- T1 tái dùng đúng mẫu fire-and-forget + metric sẵn có. T3 có số đo cụ thể trước khi chốt.

## Vấn đề (bắt buộc sửa nếu REJECT)

- Không có. Các điểm task để mở đã được chốt trong D104.x:
  - T1: thời điểm, người nhận, helper, metric.
  - T2: TLS khi dùng Sentinel.
  - T3: làm hay đóng.

## Đề xuất (không bắt buộc)

- DEBT-726 💭: các thư báo hiện có (đổi mật khẩu/MFA) cũng đếm `auth_mail` cho đồng nhất.
- DEBT-727 🟡: gỡ liên kết FI (admin trước, self-service sau), dùng `ACCOUNT_UNLINKED` + thư báo. **Người dùng chốt phạm vi.**
- DEBT-728 💭: listener `error` cho client Redis phiên fe-admin, log 1 dòng cố định có rate-limit, để tránh `[ioredis] Unhandled error event` dồn dập khi failover.
- Ngoài phạm vi: muốn đổi luôn Sentinel IdP sang TLS thì phải mở việc riêng (BE + compose mẫu).
