# Tech Lead Review — 2026-12-01 (run 103 deps5)

## Kết luận: PASS

- T1 (#29): áp 14/15 gói. **Không** lấy `@playwright/test` 1.65.1, vì DEBT-714 vẫn đỏ: X3 webkit chỉ 8/14 với cùng assert driver như run 99. Giữ 1.64.1 và ignore 1.65.1.
- T2 (#28): áp srvx 1.0.8, nhưng **phải sửa `serve.mjs`** (`serveStatic` đổi tên thành `staticMiddleware`) và chặn response lỗi của srvx (400/416) khỏi header `immutable`.
- Thêm vào T1: nâng override glob lên 14.0.6 (GHSA-qxr8, moderate, có sẵn từ trước).
- T3 (DEBT-723): cách viết test đã chốt và đã thử. Test đỏ với mutant.
- Quyết định D103.1–D103.9 ở cuối `tasks.md`.

## Kiến trúc đề xuất (nếu cần điều chỉnh)

Không đổi kiến trúc. `serve.mjs` vẫn là host srvx programmatic, middleware `assets` chỉ phục vụ `/assets/*` từ `dist/client`, miss thì rơi về app. Chỉ thêm điều kiện status ≥ 400 thì cũng rơi về app (D103.3).

## Bằng chứng (đo 2026-12-01, mốc 14 ngày = 2026-11-17)

### Ngày phát hành (`pnpm view <pkg> time`)

| Gói | Bản | Phát hành (UTC) |
|---|---|---|
| mongoose | 9.12.2 | 2026-11-16 20:01 (trẻ nhất) |
| @nestjs/common/core/platform-fastify/testing | 12.5.1 | 2026-11-16 18:57–18:58 |
| typescript-eslint | 8.73.0 | 2026-11-16 17:07 |
| @testing-library/user-event | 14.6.12 | 2026-11-16 02:31 |
| nodemailer | 10.6.0 | 2026-11-15 20:09 |
| eslint-plugin-react-refresh | 0.5.8 | 2026-11-15 10:02 |
| lucide-react | 1.73.0 | 2026-11-14 06:15 |
| eslint | 10.15.0 | 2026-11-13 21:33 |
| @playwright/test / playwright / playwright-core | 1.65.1 | 2026-11-13 21:12 / 21:15 / 21:36 (chưa có 1.65.2) |
| @nestjs/swagger 12.1.2, @nestjs/cli 12.0.13 | | 2026-11-13 13:13 |
| @fastify/static | 10.1.11 | 2026-11-13 12:20 |
| glob (D103.4) | 14.0.6 | 2026-11-12 12:02 |
| srvx | 1.0.8 | 2026-10-27 01:50 |

Phần bắc cầu: `pnpm install --frozen-lockfile` trên lockfile #29+#28 cho `✓ Lockfile passes supply-chain policies (914 entries)`.

### Spike (git worktree riêng trong scratchpad, develop `035d636`; đã xoá + `git worktree prune`)

1. `git apply` #29 (đủ 5 file), sau đó `git apply` #28: **áp sạch**, #28 chỉ đổi importer srvx và xoá `srvx@0.11.22`. Frozen pass. `pnpm install --lockfile-only` không đổi sha256 (`38b1299a…`), nghĩa là lockfile ghép là lockfile chuẩn.
2. typecheck ×4 exit 0. lint ×3 exit 0 (eslint 10.15 / ts-eslint 8.73 không có lỗi mới). `prettier --check` be sạch. Build be và fe-admin exit 0, `styles.css` không đổi.
3. Unit: be **1365/1365**, fe-sso-test **269/269**. fe-admin **đỏ 2 file**:
   - `protocol-relative-risk`: tripwire `['1.169.45','0.11.22']` ≠ `1.0.8`. Đỏ là đúng ý đồ của tripwire.
   - `serve-mjs-risk`: `SyntaxError: The requested module 'srvx/static' does not provide an export named 'serveStatic'`. Nếu merge nguyên PR #28, image fe-admin sẽ **không boot**.
   - Sau khi sửa theo D103.3 (đổi tên, guard `status >= 400`, tripwire, content-type có charset): fe-admin **1669/1669** (`serve-mjs-risk` chạy, không skip).
4. Probe `staticMiddleware` 1.0.8 trực tiếp trên `dist/client`:

   | Request | Kết quả 1.0.8 |
   |---|---|
   | `/assets/<hashed>.js` | 200 `text/javascript; charset=utf-8`, ETag |
   | cùng file, `Accept-Encoding: gzip, br` | 200 `content-encoding: br` |
   | `/assets/%2e%2e/server/server.js`, `/assets/..%2Fserver%2Fserver.js` | miss ⇒ `next()` |
   | `/assets/.vite/manifest.json`, `/assets/` | miss ⇒ `next()` |
   | `/assets/%E0%A4%A` | **400** do srvx tự trả |
   | `Range: bytes=0-9` | 206 |
   | `Range: bytes=999999999-` | **416** do srvx tự trả |

   Với code hiện tại, 400 và 416 sẽ mang `cache-control: … immutable` và thiếu header A7. Proxy hoặc CDN có thể cache response lỗi đó 1 năm. Vì vậy cần guard D103.3, và 2 case (a)/(b) khoá lại.
5. Traversal 1.0: `decodeURI` (không decode `%2F`), `join` + `startsWith(dir)`, sau đó `open` + `realpath` + so inode (chống symlink/TOCTOU), dotfile bị từ chối. Chặt hơn 0.11.
6. API host không đổi: `serve({ fetch, gracefulShutdown, middleware })`, `ready()` reject khi listen lỗi (`#listenErrorObserved`), `node.server`, plugin graceful shutdown SIGINT/SIGTERM. 1.0 còn trả 400 cho request-target không bắt đầu bằng `/` và không phải absolute-form hợp lệ. `//a` vẫn đi vào app, nên `protocol-relative-risk` vẫn xanh.
7. **X3 trên Playwright 1.65.1** (`playwright install chromium firefox webkit` ⇒ chromium-1255, firefox-1572, webkit-2388; `DEV_SEED_PASSWORD` sinh ngẫu nhiên cho lần chạy, DB `sso-idp-e2e`): **36 passed, 6 failed (4.7m)**. chromium 14/14, firefox 14/14, **webkit 8/14**. Cả 6 case đều `Error: Assertion error`: same-site "2 SSO second RP", và cross-site "1 interactive login", "3 logout + replay", "4 POST without _csrf", "5 fetch", "7 prompt=none". Đây là cùng chữ ký run 99 (8/14). Release note v1.65.1 chỉ có #43936 (decorated class static field) và #43934 (Bun column), và `assert(!this._provisionalPage)` trong `_onTargetCreated` vẫn còn ⇒ D103.2.
   - Ghi chú cho tester: lần X3 này seed lại user dev trong `sso-idp-e2e` bằng mật khẩu ngẫu nhiên. E2E/X3 tiếp theo tự chạy `db:seed-dev` với `e2e/.env` nên không ảnh hưởng.
8. Bỏ Playwright (khôi phục `e2e/package.json` rồi `pnpm install`): lockfile chỉ đổi 3 gói playwright từ 1.65.1 về 1.64.1, `git diff develop` không có dòng playwright nào, frozen pass.
9. Override glob 14.0.6 (D103.4): lockfile chỉ đổi key override và `glob@14.0.4` ⇒ `14.0.6`, frozen pass. `pnpm audit` cho "No known vulnerabilities found" (trước đó có 1 moderate GHSA-qxr8-q827-836c, có sẵn trên develop). be unit 1365, build, typecheck đều xanh.
10. T3: test D103.6 viết thử trong spike cho 6/6 xanh. Mutant `link.userId !== userId` ⇒ `false` cho **1 failed** (case user lệch). Chỉ cần `prettier --write`.

### Changelog / breaking

- **@fastify/static 10.1.11**: diff `index.js` chỉ một chỗ, khoá `indexDirs` theo `dirname(route)` trong nhánh `wildcard: false`. be đăng ký `fastifyStatic({ root: public, prefix: '/assets/', dotfiles: 'ignore' })`, tức `wildcard` mặc định true, nên không đi vào nhánh này. Int `b74-tester` (traversal) vẫn là gate.
- **Nest 12.5.1**: ParseDatePipe, Kafka/RMQ/TCP/MQTT/Redis/NATS, nunjucks, module metadata làm root module. Không có gì liên quan tới platform-fastify, middleware hay body.
- **mongoose 9.12.2**: siết `sanitizeFilter`/`sanitizeProjection` (be không dùng), `replaceOne` ném cast error (không dùng), `addToSet` BigInt (be chỉ `$addToSet` role chuỗi), cast `$and/$or/$nor` trong arrayFilters, cursor `destroy()`, reset state khi retry commit. Int FULL phủ.
- **nodemailer 10.6.0**: thêm tuỳ chọn `socketCloseTimeout`, sửa Max-Age cookie (không dùng), đóng TLS socket upgrade trên Node 27 (runtime Node 22). Int FULL với Mailpit phủ.
- **srvx 1.0**: xem spike mục 3–6.
- **Playwright 1.65.1**: xem spike mục 7.

## Điểm mạnh

- Hai PR áp ghép được mà không phải sửa lockfile bằng tay. Bỏ Playwright chỉ đổi đúng 3 gói.
- Tripwire phiên bản srvx và `serve-mjs-risk` (chạy `serve.mjs` thật) bắt được breaking trước khi lên image. Đây là đúng mục đích của DEBT-717.
- srvx 1.0 static chặt hơn: realpath + inode, dotfile bị từ chối mặc định.

## Vấn đề (bắt buộc sửa nếu REJECT)

Không có. Các điều kiện bắt buộc trong run nằm ở D103.2 (không bump Playwright), D103.3 (sửa `serve.mjs` + 2 case) và gate D103.8.

## Đề xuất (không bắt buộc)

- Không mở DEBT mới. DEBT-714 vẫn mở (cập nhật ghi chú theo D103.2). DEBT-717 đóng khi T2 xong. DEBT-723 đóng khi T3 xong.
