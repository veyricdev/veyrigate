# Test Report — 2026-12-01 (run 103 deps5, gate tester D103.8 theo kỳ vọng senior)

## Kết quả: PASS

| Gate | Kỳ vọng | Thực tế |
|---|---|---|
| Lockfile frozen, audit | sha256 trước = sau; audit high exit 0; không GHSA-qxr8; 0 dòng playwright vs develop | exit 0, `✓ Lockfile passes supply-chain policies`; sha256 `d87dbd0f…` trước = sau; audit high exit 0 và audit đầy đủ `No known vulnerabilities found` (qxr8: 0 hit); `git diff develop -- pnpm-lock.yaml` playwright: **0** dòng |
| typecheck ×4, lint, prettier be | exit 0 | 4/4 exit 0; lint exit 0 (0 error/warning); `All matched files use Prettier code style!` |
| Unit be / fe-admin / fe-sso-test | 1367 / 1671 / 269 | **1367/1367** (69 suite), **1671/1671** (69 file), **269/269** (31 file). `serve-mjs-risk` chạy, 0 skip (verbose: 2 case mới ✓) |
| Mutant tay | đỏ | M1 bỏ `link.userId` ⇒ **1 failed** (case DEBT-723); M2 bỏ `found.status >= 400` ⇒ **2 failed** (2 case D103.3). sha256 sau khôi phục = trước |
| Build | exit 0; `styles.css`, `schema.d.ts` không đổi; check:bundle 0 hit | be/fe-admin/fe-sso-test exit 0; `check:bundle … 0 hit(s)`; `gen:api` ⇒ `git diff --exit-code schema.d.ts` rc 0; `git status` trước = sau |
| Image smoke fe-admin | 18/18 + curl tay | **18/18** (`smoke rc=0`); curl tay đúng kỳ vọng senior (bên dưới) |
| Int FULL | 2557 | **2557/2557** (99 suite, 1125 s), Mailpit 220 trước khi chạy |
| E2E | 56 | **56 passed (13.7m)**, 0 failed/flaky; log `set-cookie`/`idp_session`: 0 dòng |
| X3 (Playwright 1.64.1) | 42 (14/14/14) | **42 passed (9.9m)**; ok 1–42 đủ, firefox 14 + webkit 14 đếm trực tiếp, chromium = 1–14 (log webserver chen dòng như run 102) |
| `mutate.mjs all` | 7/7 | **7/7** `expected red YES` (m1 1/53, m2 61/66, m2b 2/157, m2c 3/157, m2d 1/23, m3 17/21, m4 1/23); `be/dist sha256 before = after: true; mutant dirs left: 0` |
| Pentest on / off | must 272/272 | **272/272, should 1/1** cả hai; on: 273 check, 0 fail, `cleanupErrors []`, namespace clean, trap hits 0 |

## Lệnh đã chạy + output thực tế

Log đầy đủ ở scratchpad tester `…/scratchpad/g103/*.txt` (không commit).

| # | Lệnh | Output |
|---|---|---|
| 0 | `codegraph sync`; `docker ps -a`; cổng 3000/3300/4000/4100/4400/5173/5273/5274/8443/18200; `be/.pentest-mutant-*`; `~/.vg-drill.lock`; sha256 | Done; chỉ 3 container `veyrigate-*`; mọi cổng trống, không kill gì; không mutant dir/lock. sha256 `pnpm-lock.yaml` `d87dbd0f…`, `mfa-login.service.ts` `a6d462cd…`, `serve.mjs` `3a5e67fa…` |
| 1 | `pnpm install --frozen-lockfile`; `pnpm audit --audit-level high`; `pnpm audit`; `git diff develop -- pnpm-lock.yaml \| grep -ci playwright`; `pnpm -C e2e exec playwright --version` | rc 0, supply-chain pass, `Lockfile is up to date`; sha256 không đổi; audit rc 0/0, `No known vulnerabilities found`, qxr8 0; playwright 0; `Version 1.64.1` |
| 2 | `pnpm -C {be,fe-admin,fe-sso-test,e2e} typecheck`; `pnpm lint`; `pnpm -C be exec prettier --check "src/**/*.ts" "test/**/*.ts"` | 4/4 rc 0; lint rc 0; prettier OK |
| 3 | `pnpm -C be build`; `pnpm -C fe-admin build`; `pnpm -C fe-admin check:bundle`; `pnpm -C fe-sso-test build`; `pnpm -C fe-admin gen:api` + `git diff --exit-code schema.d.ts` | rc 0 ×5; `check:bundle scanned 23 client files … 0 hit(s)`; schema diff rc 0; `be/src/public/styles.css` `a14194c2…` không đổi; `git status` trước = sau |
| 4 | `pnpm -C be test`; `pnpm -C fe-admin test`; `pnpm -C fe-sso-test test`; `vitest run serve-mjs-risk protocol-relative-risk --reporter=verbose` | `Tests: 1367 passed, 1367 total`; `Tests 1671 passed (1671)`; `Tests 269 passed (269)`; risk 47/47, 0 skip, có `broken percent-encoding => the app's 404, never immutable` và `Range past the end of the file => the app's 404, never immutable` |
| 5 | Mutant tay (sao lưu `scratchpad/g103/bak/`, `sed` 1 match chính xác, chép lại, so sha256) | M1 `if (link.userId !== userId) {` ⇒ `if (false) {`: `pnpm -C be test -- mfa-login.service.spec` ⇒ `Tests: 1 failed, 5 passed, 6 total` (● `intent for another user (second layer, D102.3) => signed in, linkRefused, nothing linked`). M2 `if (!found \|\| found.status >= 400)` ⇒ `if (!found)`: `serve-mjs-risk` ⇒ `2 failed \| 37 passed (39)` (đúng 2 case D103.3). Cả hai file sha256 = trước |
| 6 | `docker build -f fe-admin/Dockerfile -t vg-fea-t103:local .`; `bash fe-admin/scripts/docker-smoke.sh vg-fea-t103:local` | build rc 0; smoke rc 0, 18 dòng `ok   check` (1…14 gồm 12b) |
| 7 | Curl tay: container tạm `vg-fea-t103-curl` (cùng env giả/hardening như smoke, 127.0.0.1:3301), asset `_clientId-D1FNymz4.js` | `/assets/%E0%A4%A` (`--path-as-is`) ⇒ **400, body 0 B, không `cache-control`, không `immutable`, không content-type/CSP** (hành vi có sẵn của Start, DEBT-724). `Range: bytes=999999999-` ⇒ **404**, `cache-control: no-store`, CSP có, nosniff, không `immutable`. `Accept-Encoding: br` ⇒ **200**, `content-encoding: br`, `cache-control: public, max-age=31536000, immutable`, `text/javascript; charset=utf-8`, nosniff. Container xoá (trap); image `vg-fea-t103:local` xoá theo tên (`image_gone`) |
| 8 | SMTP banner; `timeout 40m pnpm -C be test:int` (04:27→04:46Z) | `220 d34120f10a43 Mailpit ESMTP Service ready`; rc 0, `Test Suites: 99 passed`, **`Tests: 2557 passed, 2557 total`**, `Time: 1125.01 s` |
| 9 | `DEBUG=pw:webserver timeout 40m pnpm -C e2e e2e` (04:46→05:00Z) | rc 0, **`56 passed (13.7m)`** |
| 10 | `DEBUG=pw:webserver timeout 30m pnpm -C e2e e2e:x3` (05:00→05:10Z), browser có sẵn, không cài lại | rc 0, **`42 passed (9.9m)`**, 0 ✘/failed/flaky |
| 11 | `timeout 40m node be/scripts/pentest/mutate.mjs all` (05:10→05:14Z) | 7/7 `expected red YES`; `be/dist sha256 before = after: true; mutant dirs left: 0; git status new entries (besides mutant evidence): none` |
| 12 | SMTP 220; `timeout 25m node be/scripts/pentest/pentest.mjs` (timing on, chính thức, →05:17Z) | rc 0, **`summary must 272/272, should 1/1; namespace clean true; trap hits 0`**; evidence `pentest-20261201T051703Z.json`: `ok true`, 273 check, 0 fail, `cleanupErrors []` |
| 13 | `timeout 15m node be/scripts/pentest/pentest.mjs --timing off --evidence <scratchpad>/g103/off` (→05:20Z) | rc 0, **`summary must 272/272, should 1/1; namespace clean true; trap hits 0`** |
| 14 | Grep evidence `*20261201T05*` + `off/`: JWT `eyJ….eyJ`, `$argon2`, `otpauth://`, `BEGIN … PRIVATE`, `Bearer <≥16>`, URI `scheme://user:pass@` | **0 hit** (rc 1) |
| 15 | Dọn | `docker ps -a` chỉ 3 container `veyrigate-*`; không `be/.pentest-mutant-*`; sha256 lockfile/`mfa-login.service.ts`/`serve.mjs` = bước 0; `git status` = trước, chỉ thêm 8 file evidence |

## Test FAIL

Không có.

## File evidence mới chưa track (orchestrator commit khi đóng run)

- `docs/agile/sso-idp/runs/90-X6-pentest-signoff/evidence/pentest-20261201T051703Z.json` (lượt chính thức, timing on, must 272/272).
- 7 file `pentest-mutant-20261201T051105Z.json`, `…051128Z`, `…051151Z`, `…051214Z`, `…051301Z`, `…051323Z`, `…051401Z`.
- Lượt `--timing off` nằm ở scratchpad tester.

## Coverage acceptance criteria (T1–T3, D103.1–D103.8)

- [x] T1 #29 trừ Playwright: lockfile 0 dòng playwright vs develop, `playwright --version` 1.64.1, frozen pass sha256 không đổi; X3 42 trên 1.64.1 (#1, #10)
- [x] T1 các gói còn lại: @fastify/static 10.1.11 (int static-assets/b74-tester trong FULL 2557), mongoose 9.12.2 (int FULL, Mongo 7 rs0), nodemailer 10.6 (int FULL với Mailpit 220, pentest `HYG-SMTP`), Nest 12.5.1/swagger 12.1.2 (build, `schema.d.ts` không đổi, E2E admin-openapi), eslint/ts-eslint (lint rc 0)
- [x] D103.4 glob 14.0.6: `pnpm audit` sạch, không GHSA-qxr8 (#1)
- [x] T2 srvx 1.0.8: fe-admin build + unit 1671 (`serve-mjs-risk` 39/39 chạy, tripwire `protocol-relative-risk`), image smoke 18/18, curl tay (#6, #7), mutant M2 đỏ (#5)
- [x] T3 DEBT-723: be unit 1367, mutant M1 đỏ đúng case lớp 2 (#5)
- [x] Gate D103.8: typecheck ×4, lint, prettier, build ×3, int 2557, E2E 56, X3 42, pentest on/off 272/272, mutations 7/7

## Coverage security invariants / risk matrix

| Chiều | Đã kiểm | Bằng chứng |
|---|---|---|
| Input: percent-encoding hỏng trên `/assets/*` | không mang `immutable`/`cache-control` (400 trần có sẵn, DEBT-724) | unit (a); curl #7; M2 đỏ |
| Input: Range ngoài file | 404 app, CSP, `no-store`, không `immutable` | unit (b); curl #7; M2 đỏ |
| Exposure/cache: asset br | 200 br, `immutable`, nosniff | curl #7; smoke check 5 |
| Input: traversal/dotfile/`//a` (srvx 1.0) | 404 app / không lộ `dist/server` | `serve-mjs-risk`, `protocol-relative-risk` 47/47; smoke |
| Identity: intent link của user khác (lớp 2) | đăng nhập, `linkRefused`, không link, không revoke, không `ACCOUNT_LINKED` | DEBT-723 unit; M1 đỏ |
| Authz/CSRF/IDOR/injection toàn hệ thống | không hồi quy sau bump Nest/mongoose/@fastify/static | pentest 272/272 on/off; mutate 7/7 (m3 IDOR cross-tenant 17/21) |
| Supply chain | 14 ngày, không exclude mới, audit sạch | #1 |
| Exposure: evidence/log | 0 secret trong evidence; 0 `set-cookie`/`idp_session` trong log E2E | #14, #9 |
| Failure: listen lỗi | exit 1, `EADDRNOTAVAIL` logged | smoke check 14 |

## Quan sát (không chặn)

- Không mở DEBT mới. DEBT-724 💭 (400 trần, senior mở) xác nhận trên image: body rỗng, không header cache.

## Retry 1 (D103.10, cross-spawn 7.1.2, GHSA-ghv9-86vm-4v8m): PASS

Gate delta trên working tree chưa commit (`pnpm-workspace.yaml` + `pnpm-lock.yaml` + docs). cross-spawn chỉ nằm ở tooling dev (eslint, jest `jest-changed-files>execa@5.1.1`), nên gate tập trung vào lockfile/audit và các công cụ spawn qua nó. Gate đầy đủ trên code giữ nguyên kết quả ở trên.

| Gate | Lệnh | Kết quả thực tế |
|---|---|---|
| Frozen + sha256 | `sha256sum pnpm-lock.yaml; pnpm install --frozen-lockfile; sha256sum pnpm-lock.yaml` | exit 0, "Lockfile passes supply-chain policies", "Lockfile is up to date"; sha256 `8d97b3a94c39…977d` trước = sau |
| Audit high | `pnpm audit --audit-level high` | exit 0 |
| Audit đầy đủ | `pnpm audit` | "No known vulnerabilities found" |
| why | `pnpm why -r cross-spawn` | chỉ một gốc `cross-spawn@7.1.2` (eslint ×2 variation, execa); `grep -c "cross-spawn@7.0" pnpm-lock.yaml` = 0 |
| Link thực | `readlink -f node_modules/.pnpm/{execa@5.1.1,eslint@10.15.0_*}/node_modules/cross-spawn` | cả 3 trỏ `cross-spawn@7.1.2` |
| Typecheck ×4 | `pnpm typecheck` | fe-sso-test, e2e, fe-admin, be: Done, exit 0 |
| Lint | `pnpm lint` | be, fe-admin, fe-sso-test Done, exit 0 (eslint chạy trên 7.1.2) |
| Prettier be | `pnpm -C be exec prettier --check "src/**/*.ts" "test/**/*.ts"` | "All matched files use Prettier code style!" |
| Unit be (jest) | `pnpm -C be test` | 69 suites, **1367/1367** |
| Unit fe-admin | `pnpm -C fe-admin test` | 69 files, **1671/1671** (dist có sẵn, serve-mjs-risk chạy) |
| Unit fe-sso-test | `pnpm -C fe-sso-test test` | 31 files, **269/269** |
| Int (jest int) | `pnpm -C be test:int static-assets` | 1 suite, **12/12** |
| E2E (Playwright webServer spawn trên Windows) | `pnpm -C e2e e2e tests/logout.spec.ts` | **2/2** passed (1.3m), 3 webServer boot + tắt sạch, không còn listener sau khi chạy |

Quan sát (không chặn): virtual store local còn thư mục mồ côi `node_modules/.pnpm/cross-spawn@7.0.6` từ lần cài trước. Không gói nào link tới nó (kiểm bằng `readlink`, `.modules.yaml` chỉ có 7.1.2). CI cài mới nên không có; local sẽ mất khi `pnpm store prune`/cài lại sạch.

Không chạy lại (ngoài phạm vi delta, không đổi code/runtime deps): build/image smoke, int FULL, E2E đầy đủ, X3, pentest, mutations. Tiếp: orchestrator commit + push + CI 9/9.
