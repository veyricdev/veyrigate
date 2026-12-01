# Run 104 — DEBT-719 + DEBT-701 + DEBT-724 (M8, bảo mật tài khoản & vận hành)

Tiêu chí: dùng được ở production; người dùng ủy quyền "việc nào tự quyết được thì làm" (2026-11-18), "tiếp tục" (2026-12-01). Đọc trước: `STATUS.md`, `spec.md` (mail, federation §9.9, fe-admin BFF), `plan.md` §12 (D94.x mail/SMTP pool, D95.x `SsoMailDropped`, D97.x fe-admin Redis `rediss://` + ACL — nhất là D97.22, D101.x, D102.x, D103.3), `runbook-deploy.md` §7 + phần Redis fe-admin, `backlog.md` DEBT-719/701/724.

## Ràng buộc
- Hạ tầng chung: KHÔNG compose up / tạo container / FLUSH / drop DB không phải của mình / restart container. Sentinel test: chỉ dùng hạ tầng/harness sentinel có sẵn trong repo (run 53c/61–65) đúng cách các run trước, không tự dựng container mới ngoài cơ chế đó — tech-lead chốt.
- Không đọc/sửa `be/.env`, `be/keys`, `.vscode/mcp.json`, `.mcp.json`, `.claude/`, `.github/agents`. Không in secret/PEM header. Giá trị trông như secret trong test dựng lúc chạy (gitleaks).
- Không thêm dependency mới trừ khi tech-lead chốt (≥ 14 ngày). Không `npx`/`dlx`; không `git stash`/checkout. Playwright giữ 1.64.1.
- Đọc code qua CodeGraph MCP; terminal = Git Bash; pnpm 12 không có `-s`. Không commit (orchestrator commit).

## T1 [BE] DEBT-719 — thư thông báo khi gắn danh tính federation mới
- [x] backend-dev
Mọi đường ghi `ACCOUNT_LINKED` (nhánh không MFA và nhánh MFA D102.3) gửi thư fire-and-forget cho chủ tài khoản như thư đổi mật khẩu: không chứa email/sub provider, có tên provider + thời điểm + link `/account/sessions` (+ hướng dẫn nếu không phải bạn), đếm `auth_mail`, không chặn/không làm lỗi luồng liên kết, không gửi khi DuplicateError/không link. Int (Mailpit) + nội dung không rò rỉ.

## T2 [FE/ops] DEBT-701 — fe-admin session Redis hỗ trợ Sentinel
- [x] frontend-dev
`createSessionRedis` chỉ nhận URL standalone; thêm cấu hình Sentinel (vd `SESSION_REDIS_SENTINELS` + tên master + TLS/ACL như IdP, `enableTLSForSentinelMode`) để console không 503 khi failover. Giữ D97.22 (Redis riêng khuyến nghị), validate env fail-fast, runbook-deploy cập nhật. Test unit cấu hình + (nếu khả thi) failover trên harness sentinel có sẵn.

## T3 [FE] DEBT-724 — header A7 cho response 400 trần của Start (percent-encoding hỏng)
- [x] frontend-dev
Tech-lead quyết làm hay đóng ⚠ có lý do. Nếu làm: bọc `app.fetch` trong `serve.mjs`, response thiếu header A7 thì thêm bộ tối thiểu (CSP, nosniff, `no-store`…), không đụng response đã có; test `serve-mjs-risk` + image smoke.

## Thứ tự
Tech-lead fold (D104.x cuối file + `review-techlead.md`) → backend-dev (T1) → frontend-dev (T2, T3) → senior → tester (gate: frozen + audit, typecheck ×4, lint, unit be/fe-admin/fe-sso-test, build + image smoke fe-admin, int FULL ≥ 2557 + mới, E2E 56, X3 42, pentest on/off must 272/272, mutations 7/7, + phần tech-lead thêm).

## Quyết định tech-lead (D104.x, 2026-12-01) — chi tiết + bằng chứng: `review-techlead.md`

### T1 DEBT-719 — thư báo gắn danh tính
- **D104.1 (phạm vi)**: chỉ có 2 chỗ ghi FI vào tài khoản **đã có**, cả hai đều sau khi `identities.link` thành công:
  - `FederationService.completeLink` (nhánh không MFA);
  - `MfaLoginService.complete` (nhánh vé MFA D102.3, khi `linked`).
  - `provision` (user mới qua Google/GitHub) **không** gửi thư.
  - Không gửi khi: sai mật khẩu/binding, `user_mismatch`, `linkRefused`, `DuplicateError`, lỗi khác ⇒ 500, vé hết hạn/sai mã, replay.
- **D104.2 (thời điểm)**: gửi **ngay sau khi `identities.link` resolve thành công**, trước audit `ACCOUNT_LINKED`. Thư gắn với việc FI đã ghi: audit/throttle lỗi sau đó thì thư vẫn đi, vì FI vẫn còn. Gửi kiểu fire-and-forget (`void …`), không bao giờ đổi outcome/status/cookie.
- **D104.3 (người nhận)**: email **hiện tại trong DB** của `userId` (`users.findById`), **không** dùng `pending.email` hay `link.email` của vé. Không có user ⇒ không gửi.
- **D104.4 (nội dung)**: template `accountLinkedMessage(to, providerLabel, atIsoUtc, accountUrl)` trong `mailer/templates.ts`, cùng khuôn `mfaNotice`, mọi phần đều qua `escapeHtml`.
  - Subject cố định: `A new sign-in method was added to your account`.
  - Thân thư gồm:
    - nhãn provider lấy từ bảng cố định `{google:'Google', github:'GitHub'}` (chuyển `PROVIDER_LABELS` từ `federation.controller.ts` sang `providers.ts` để dùng chung);
    - thời điểm ISO UTC;
    - link `new URL('/account/sessions', issuer)`;
    - câu cố định: nếu không phải bạn thì có người biết mật khẩu ⇒ đặt lại mật khẩu, đăng xuất các phiên khác ở link trên, liên hệ quản trị viên để gỡ cách đăng nhập này.
  - **Không** chứa email (tài khoản hay provider), `providerId`/sub, IP, User-Agent, request id, token.
- **D104.5 (một helper)**: một hàm dùng chung (ví dụ `federation/account-linked-notice.ts`), gọi từ cả 2 chỗ, không chép 2 khối. Inject `MAILER` vào `FederationService` (`MailerModule` là `@Global`).
  - Lỗi (`findById` hoặc `send` reject, kể cả `queue_full`/`recipient rejected`), theo đúng thứ tự:
    1. `observeBackgroundWriteFailure('auth_mail')`;
    2. log cố định `Account linked notice delivery failed`, không có email/id;
    3. `.catch(() => undefined)`, như `issueToken`.
  - Không thêm label metric mới. Thư bị bỏ vì hàng đợi đầy vẫn được đếm sẵn trong `sso_mail_dropped_total` (D95).
- **D104.6 (test BE)**:
  - Unit `templates.spec`: nội dung, escape HTML, không có email.
  - Int `federation.int-spec` (outbox `mails`, lọc theo subject):
    - (a) không MFA ⇒ đúng 1 thư tới email tài khoản. Text có `Google`, ISO UTC, URL `/account/sessions`. Text/html không chứa email, `providerId`.
    - T1-1 MFA ⇒ 0 thư sau `POST /auth/link`, 1 thư sau TOTP đúng. T1-2 (recovery) ⇒ 1 thư.
    - 0 thư ở (b), (j)/T1-8, T33-4/T1-9, T1-13, và khi provision user mới.
    - (f)/T1-6 replay ⇒ vẫn đúng 1 thư.
    - Mailer reject ⇒ vẫn `linked`, có FI, `sso_background_write_failures_total{what="auth_mail"}` +1, log không có email.
  - Int `mailer.int-spec` (Mailpit thật): `SmtpMailer` gửi `accountLinkedMessage` ⇒ đúng subject, HTML có `<a href=".../account/sessions">`, Text/HTML không chứa địa chỉ nhận.
- **D104.7 (docs)**:
  - spec §9.9: thêm 1 dòng về thư báo.
  - runbook-ops: hàng `auth_mail` thêm "thư thông báo gắn danh tính". Ghi rõ thư báo bị mất thì không có cách xin lại; người dùng xem `/account/sessions`.

### T2 DEBT-701 — fe-admin session Redis qua Sentinel
- **D104.8 (env)**: đặt **đúng một** trong hai: `SESSION_REDIS_URL` (giữ nguyên D97.22) **hoặc** `SESSION_REDIS_SENTINELS`. Có cả hai hoặc không có cái nào ⇒ boot fail, log nêu tên biến.
  - `SESSION_REDIS_SENTINELS`: `host:port[,…]`, IPv6 viết `[addr]:port`, cổng 1–65535, không có userinfo/scheme.
  - `SESSION_REDIS_SENTINEL_MASTER`: bắt buộc khi có SENTINELS, regex `^[A-Za-z0-9._-]+$`.
  - Tuỳ chọn: `SESSION_REDIS_SENTINEL_PASSWORD`, `SESSION_REDIS_USERNAME`, `SESSION_REDIS_PASSWORD`, `SESSION_REDIS_DB` (int ≥ 0, mặc định 0).
  - `SESSION_REDIS_TLS`: `true` hoặc `false`.
  - Các biến chỉ dành cho Sentinel mà đặt khi không có SENTINELS ⇒ boot fail (như BE `validation.schema.ts` 239–251).
  - Message lỗi cố định, không bao giờ in giá trị.
- **D104.9 (production, chế độ Sentinel)**:
  - `SESSION_REDIS_USERNAME` khác rỗng và khác `default`; `SESSION_REDIS_PASSWORD` bắt buộc.
  - `SESSION_REDIS_TLS` phải **đặt tường minh**, thiếu ⇒ boot fail.
    - `true` ⇒ TLS tới cả master/replica lẫn sentinel.
    - `false` ⇒ vẫn boot, nhưng WARN 1 lần `session Redis Sentinel without TLS: internal network only`. Đây là cùng mô hình Sentinel IdP (runbook-deploy §10, mạng `internal`).
  - Dev không bắt buộc các điều trên.
- **D104.10 (client)**:
  - Tách hàm thuần `sessionRedisOptions(env)`. `createSessionRedis(env, extra?)`, trong đó `extra` chỉ để test truyền `natMap`.
  - Sentinel: giữ `commandTimeout: 1000`, `maxRetriesPerRequest: 1`, `enableOfflineQueue: false`; thêm `sentinels`, `name`, `sentinelPassword`, `username`, `password`, `db`.
  - TLS `true` ⇒ `tls: {}`, `sentinelTLS: {}`, `enableTLSForSentinelMode: true`. Theo ioredis 6.0.0 `SentinelConnector`: `tls` chỉ áp cho master khi bật `enableTLSForSentinelMode`, còn `sentinelTLS` áp cho kết nối tới sentinel.
  - **Không bao giờ** `rejectUnauthorized: false`; CA riêng dùng `NODE_EXTRA_CA_CERTS`.
  - Không thêm `failoverDetector`/`reconnectOnError` (giống BE).
  - Chế độ URL giữ nguyên option như hiện tại.
- **D104.11 (test FE)**:
  - Unit `env-matrix`/`env.test`, mỗi quy tắc D104.8/9 có case riêng:
    - có cả hai / không có cái nào;
    - thiếu master;
    - sentinels sai (`user:pw@h:1`, `h`, `h:0`, `h:70000`);
    - biến Sentinel đặt lẻ khi không có SENTINELS;
    - production: thiếu username hoặc username `default`, thiếu password, thiếu TLS;
    - message không chứa giá trị.
  - Unit `sessionRedisOptions`: URL, Sentinel TLS on, Sentinel TLS off.
  - `check-bundle`: quét thêm tên các biến mới.
  - Image smoke **12c**: production + SENTINELS không có USERNAME ⇒ exit 1, log nêu tên biến, không in giá trị.
- **D104.12 (failover thật — LÀM, cần orchestrator duyệt)**: dùng harness có sẵn `be/scripts/sentinel-test-env.sh`.
  - Harness **tạo container tạm**: `vg-b73c-redis-a` (127.0.0.1:16390), `vg-b73c-redis-b` (:16391), `vg-b73c-sentinel` (:26390), mạng `vg-b73c-net`, không có volume.
  - Dọn bằng `bash be/scripts/sentinel-test-env.sh down`: chỉ xoá đúng 3 tên container và 1 mạng ở trên.
  - `up` tự gọi `down` trước, nên phải kiểm `docker ps -a --filter name=vg-b73c` **rỗng** trước khi `up` (lúc fold: rỗng).
  - Test `fe-admin/test/session-redis.sentinel.ts`, chạy với config riêng `vitest.sentinel.config.ts` (chỉ include `test/**/*.sentinel.ts`) và script `test:sentinel`. Không có harness ⇒ fail kèm lệnh, không skip.
  - Kịch bản:
    1. `createSessionRedis` thật + `natMap`, chờ `ready`, `SET`/`GET` key `fea:sentinel-test:*`.
    2. `docker stop vg-b73c-redis-a` ⇒ lệnh reject trong ≤ 1 s + biên, không treo, không trả thành công cũ.
    3. ≤ 15 s sau ghi/đọc được trên master mới.
    4. `docker start` lại master cũ.
  - Chạy `up` lại trước mỗi lần test, vì test BE cũng đổi master.
  - CI: thêm sau bước `test:sentinel` của BE, chạy `up` lại rồi `pnpm -C fe-admin test:sentinel`. Nếu job đó chưa cài deps fe-admin thì đặt trong job fe-admin, có `up` riêng + `down` `if: always()`.
  - Nếu orchestrator không duyệt: bỏ D104.12; unit test vẫn đủ để đóng DEBT-701 kèm ghi chú.
- **D104.13 (runbook-deploy §7 "Redis phiên")**:
  - Thêm biến Sentinel vào bảng env.
  - Vẫn **khuyến nghị Redis riêng**.
  - Dùng chung Sentinel IdP thì bắt buộc user ACL `fea`. `ACL SETUSER` **không replicate**: chạy trên mọi node hoặc dùng `aclfile`. Chạy `ACL DRYRUN` trên từng node.
  - TLS `true` cần SAN khớp hostname/IP mà sentinel announce. `false` chỉ dùng trong mạng `internal`.
  - Xoá câu "không hỗ trợ Sentinel (DEBT-701)".

### T3 DEBT-724 — header A7 cho 400 trần
- **D104.14 (LÀM)**: đo trên `dist/server/server.js` hiện tại:
  - `app.fetch` với `/khac/%E0%A4%A` và `/assets/%E0%A4%A` ⇒ 400, **0 header**, body rỗng, headers **mutable**.
  - `/healthz`, `/nope` ⇒ đủ 8 header A7.
  - Kết luận: 400 sinh trong handler Start, trước `withSecurityHeaders`.
  - Cách sửa trong `serve.mjs`: `serve({ fetch: withFallbackHeaders, … })`, **không** đổi `assets`. `withFallbackHeaders`:
    - Chỉ khi `!res.headers.has("content-security-policy")` thì `set`:
      - `content-security-policy: default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`
      - `x-content-type-options: nosniff`
      - `cache-control: no-store`, chỉ khi chưa có `cache-control`
      - `referrer-policy: no-referrer`
    - `set` throw ⇒ trả `res` nguyên trạng. Không bao giờ `new Response(res.body)` (run 92).
  - Self-check boot vẫn gọi `app.fetch` trực tiếp.
- **D104.15 (test)**:
  - `serve-mjs-risk` +1 case: socket thô gửi 2 path hỏng ⇒ 400 có đúng 4 header, không có `immutable`, process sống, `/healthz` sau đó vẫn 200. Một 404 thường vẫn giữ CSP có nonce (không bị ghi đè).
  - Image smoke **9d**: 400 có CSP `default-src 'none'` + `nosniff`.

### Gate + debt
- **D104.16 gate tester**:
  - frozen + audit; typecheck ×4; lint.
  - Unit: be ≥ **1368**; fe-admin ≥ **1683**; fe-sso-test 269.
  - Build + image smoke fe-admin **20/20** (18 + 9d + 12c).
  - Int FULL ≥ **2562** (2557 + ≥ 5 case D104.6).
  - be `test:sentinel` + fe-admin `test:sentinel` (nếu D104.12 được duyệt).
  - E2E 56; X3 42; pentest on/off must 272/272; mutations CI 7/7.
  - Mutation tay, mỗi mutant phải đỏ ≥ 1 test:
    - (m1) bỏ gửi thư ở nhánh MFA;
    - (m2) gửi thư trước khi bắt `DuplicateError`;
    - (m3) bị loại: gửi tới `pending.email`/`link.email` là mutant tương đương qua HTTP. Khi link thành công, email đó đã đăng nhập được nên bằng email DB; (j)/T1-8 đổi email ⇒ không link. D104.3 chỉ là phòng thủ, không cần test.
    - (m4) bỏ `observeBackgroundWriteFailure('auth_mail')`;
    - (m5) bỏ kiểm `default` ở production Sentinel;
    - (m6) TLS `true` nhưng không bật `enableTLSForSentinelMode`;
    - (m7) bỏ wrapper `serve.mjs`;
    - (m8) wrapper ghi đè CSP đã có.
- **D104.17 debt mới**:
  - DEBT-726 💭: thư đổi mật khẩu/MFA không đếm `auth_mail`.
  - DEBT-727 🟡: không có đường gỡ FI (user hay admin), `ACCOUNT_UNLINKED` không dùng; thư D104.4 chỉ chỉ được tới "liên hệ quản trị viên", và admin hiện chỉ khoá được tài khoản.
  - DEBT-728 💭: client Redis phiên fe-admin không có listener `error` ⇒ ioredis in `Unhandled error event` mỗi lần reconnect.

### Orchestrator chốt (2026-12-01)
- **D104.12 KHÔNG duyệt**: ràng buộc người dùng "không tạo container" (ngoại lệ duy nhất `vg-b73-vault` qua preflight) ⇒ không chạy `be/scripts/sentinel-test-env.sh up` (tạo `vg-b73c-*` + mạng). Bỏ test failover thật fe-admin và bỏ `test:sentinel` khỏi gate D104.16; DEBT-701 đóng bằng unit `sessionRedisOptions` + image smoke 12c, ghi chú "failover thật chưa chạy — chạy trên môi trường thật/CI khi người dùng duyệt".
- DEBT-727 (gỡ liên kết federation): để người dùng chốt, không làm trong run này.
