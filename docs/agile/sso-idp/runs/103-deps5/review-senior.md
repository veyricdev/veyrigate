# Senior Review — 2026-12-01 (run 103 deps5)

## Kết luận: PASS

## Tổng quan

Diff đúng phạm vi D103.1–D103.7, không có thay đổi ngoài task (bỏ qua `.vscode/mcp.json`, `.mcp.json` theo brief).

- Lockfile: đúng #29 + #28, trừ Playwright. `git diff develop -- pnpm-lock.yaml` có **0** dòng `playwright`. Glob đổi `14.0.4` ⇒ `14.0.6` (cả key override). `srvx@0.11.22` bị xoá, `srvx@1.0.8` thành direct. `pnpm install --frozen-lockfile` cho "Lockfile passes supply-chain policies", sha256 trước và sau như nhau (`d87dbd0f…`). Gói bắc cầu mới `@eslint/config-array@0.23.6` phát hành 2026-11-13, đủ 14 ngày.
- `serve.mjs`: đổi tối thiểu, chỉ gồm tên import và guard `found.status >= 400`. Comment nêu rõ lý do. Vẫn giữ nguyên tắc không bọc lại `found.body` (run 92).
- Test có sức bắt:
  - 2 case `serve-mjs-risk` chạy `serve.mjs` thật. frontend-dev đã chạy mutant bỏ guard và 2 case này đỏ.
  - Tripwire `protocol-relative-risk` đã đổi sang 1.0.8.
  - D103.6 kiểm đúng nhánh `link.userId !== userId` (`mfa-login.service.ts:360`), assert cả 4 điểm: không `link`, không `revoke`, có `AUTH_LOGIN_SUCCESS`, không `ACCOUNT_LINKED`. Có thêm case control để bảo đảm harness thật sự đi vào nhánh link.
- Senior chạy lại: fe-admin `serve-mjs-risk` + `protocol-relative-risk` **47/47**, be `mfa-login.service.spec` **6/6**.

## 🔴 Blocker

Không có.

## Security invariants / trust boundaries đã kiểm

Senior đo song song trên build thật (`fe-admin/dist`, Start 1.169.45, env giả như `docker-smoke.sh`, `NODE_ENV=production`, 127.0.0.1):
- **OLD** = `serve.mjs` của develop + srvx 0.11.22 (lấy từ virtual store, dựng ở `fe-admin/node_modules/.cache/`).
- **NEW** = working tree + srvx 1.0.8.

Process và thư mục tạm đã dừng và xoá.

| Request | OLD 0.11 | NEW 1.0.8 | Đánh giá |
|---|---|---|---|
| GET asset | 200, `immutable`, nosniff, `text/javascript` | 200, `immutable`, nosniff, `text/javascript; charset=utf-8`, weak ETag, Last-Modified, `Vary` | ok |
| HEAD asset | 200, len 0 | 200, len 0 | ok |
| `Accept-Encoding: br` / `gzip` | br / gzip, `Vary` | br / gzip, `Vary`, ETag riêng theo encoding (`-br`/`-gzip`) | ok, không lẫn cache |
| `If-None-Match` / IMS | 200 | 304 + `immutable` + nosniff | ok |
| `Range: bytes=0-9` (kể cả kèm br) | 200 cả file | 206, 10 byte, không nén | ok |
| `Range: bytes=999999999-` (GET) | 200 cả file | **404 app, CSP, no-store** (guard) | ok, đúng D103.3 |
| `Range` rác / nhiều đoạn | 200 | 200 | ok |
| POST trên asset | 404 app, CSP | 404 app, CSP | ok |
| `/assets/%2e%2e/server/server.js` | 307 app (normalize), CSP | giống OLD | ok, không lộ `dist/server` |
| `/assets/..%2Fserver%2Fserver.js`, `/assets/.vite/manifest.json`, `/assets/`, `/assets/a%00.js`, `/assets/nope.js`, `//a` | 404 app, CSP | giống OLD | ok |
| absolute-form `GET http://evil.example/...` | đi vào app/asset, không dùng Host lạ | giống OLD | ok (URL dựng từ `APP_URL`) |
| **`/assets/%E0%A4%A`, `/khac/%E0%A4%A`, `/assets/%3Cscript%3E%E0%A4%A`** | **400, body rỗng, không CSP/cache-control/content-type** | **giống hệt OLD** | **có sẵn, không phải hồi quy** (xem dưới) |

Kết luận về 400 trần mà frontend-dev báo:
- Đây là hành vi có sẵn của Start: bước decode URL trả 400 trước middleware header A7. Trên develop với srvx 0.11 cũng ra đúng như vậy. srvx 0.11 static không decode nên miss, rơi về app và app trả 400. srvx 1.0 static trả 400, guard chuyển tiếp về app, app vẫn trả 400.
- Vô hại:
  - Body rỗng, không có `content-type`, không phản chiếu input (đã thử với `%3Cscript%3E`).
  - Không có `cache-control`, và 400 không được cache heuristic theo RFC 9111.
  - Không có `immutable`.
- Guard vẫn cần: frontend-dev đã chạy mutant bỏ guard và thấy 400 mang `immutable`.
- Mở **DEBT-724 💭** để bổ sung header A7 cho response này nếu muốn.

**Kỳ vọng đúng cho tester (thay curl tay trong D103.8 "`/assets/%E0%A4%A` ⇒ 404 có CSP"):**
- `/assets/%E0%A4%A` ⇒ **400**, body rỗng, **không** `immutable`, **không** `cache-control`.
- Thêm `GET /assets/<hashed>.js` kèm `Range: bytes=999999999-` ⇒ **404 có CSP + `no-store`**, không `immutable`. Đây mới là curl xác nhận guard trên image.
- Curl br giữ nguyên: 200, `content-encoding: br`, `immutable`, `nosniff`.
- Unit (a) trong `serve-mjs-risk` vẫn đúng với 404, vì fixture app trả 404 cho mọi path.

Các mặt khác:
- **Identity/authz/state**: T3 chỉ thêm test, không đổi code sản phẩm. Nhánh lớp 2 vẫn fail-safe (đăng nhập, không link, không revoke).
- **Supply chain**: không thêm exclude, giữ quy tắc 14 ngày. glob 14.0.6 đóng GHSA-qxr8. Dependabot ignore `@playwright/test` `['1.65.0','1.65.1']` có comment lý do và DEBT-714.
- **Failure**: `server.ready()` reject khi listen lỗi (smoke check listen ở tester). Client đóng giữa chừng không làm process chết (`serve-mjs-risk` run 92/93 xanh; process vẫn sống sau các probe dưới).

## 🟡 Nên sửa

Không có.

## 💭 Nit

- 💭 **400 trần (DEBT-724)**: xem trên. Hành vi có sẵn, vô hại, không chặn run.
- 💭 **Nén br của srvx 1.0 yếu hơn**: bundle index 357803 B. Với br, OLD ra 97893 B, NEW ra 113833 B, gần bằng gzip (113114 B). Có vẻ 1.0 nén br ở mức quality thấp để nhanh. Asset `immutable` nên mỗi client chỉ tốn một lần. Khi có CDN/proxy nén trước thì không còn đáng kể. Không mở DEBT.
- 💭 **Client half-close** (gửi FIN ngay sau request, ví dụ `nc -N`): OLD trả cụt (65751/357803 B), NEW trả 0 byte cho asset. Cả hai đều hỏng, không client HTTP thường nào làm vậy, và process không chết. Chỉ ghi nhận, không mở DEBT.
- 💭 Status line srvx 1.0 không có reason phrase (`HTTP/1.1 200 `). Đúng RFC 9112 (reason phrase tuỳ chọn) và giống response của app ở OLD.

## ✂️ Ponytail

Lean already. Ship.

Diff `serve.mjs` chỉ +3/-2 thực chất. Test thêm bằng một `it.each` 2 dòng dữ liệu. Harness T3 chỉ thêm `link?` và `identities` jest.fn, không có abstraction mới.

## Delta retry 1 (D103.10, cross-spawn GHSA-ghv9-86vm-4v8m): PASS

- **Theo runbook-deploy §7**:
  - Advisory critical, mọi bản vá (7.1.0–7.1.2, phát hành 2026-11-28/29) đều < 14 ngày, nên đúng điều kiện ngoại lệ.
  - `minimumReleaseAgeExclude` ghi đúng một version chính xác `cross-spawn@7.1.2`, kèm GHSA, D103.10, hạn và DEBT-725.
  - Override được giới hạn trong dải `>=7.0.0 <7.1.0`.
- **Lockfile**: chỉ đổi key override, `cross-spawn@7.0.6` ⇒ `7.1.2` (resolution + snapshot) và 3 tham chiếu (eslint ×2, execa 5.1.1). Không còn `cross-spawn@7.0.x`. Dependency của 7.1.2 (`which`, `path-key`, `shebang-command`) không đổi.
- **Senior tự chạy**:
  - `pnpm install --frozen-lockfile`: "Lockfile passes supply-chain policies", sha256 trước và sau như nhau (`8d97b3a9…`).
  - `pnpm audit --audit-level high`: exit 0. `pnpm audit`: "No known vulnerabilities found".
- **Image production**:
  - `pnpm --filter ./be why cross-spawn --prod` và `--filter ./fe-admin` đều rỗng.
  - `be/dist` và `fe-admin/dist` không chứa cross-spawn.
  - Gói chỉ nằm trong tooling dev/build (eslint, jest), không có trong image.
- **Chọn 7.1.2 là hợp lý**: đây là bản 7.1.x mới nhất. Bản này gồm bản vá chính (7.1.0), phần vá thêm cho các đường vòng (7.1.1) và sửa hồi quy `%~dp0` của 7.1.1, vốn làm hỏng cmd-shim `.bin/*.cmd` trên Windows dev. Vì bản nào cũng phải đi qua ngoại lệ, lấy bản mới nhất là đúng.
- 💭 Hạn ghi 2026-12-14. 7.1.2 đủ 14 ngày lúc 2026-12-13T03:57Z, nên runbook ("ngày bản đó đủ 14 ngày") hiểu chặt là 12-13. Lệch theo hướng an toàn, vì entry chỉ bị gỡ ở lần bump sau ngày đó. Không cần sửa.
