# Test Report — 2026-12-01 (run 104 notify-ha, gate tester D104.16 + "Orchestrator chốt")

## Kết quả: PASS

D104.12 (failover thật) **không duyệt** ⇒ không chạy `sentinel-test-env.sh` / `test:sentinel`, không tạo container `vg-b73c-*`. Container duy nhất tạo ra là container tạm của image smoke (`vg-fea-smoke-*`, script tự xoá theo tên) + image `vg-fea-t104:local` (xoá theo tên).

| Gate | Kỳ vọng | Thực tế |
|---|---|---|
| Lockfile frozen, audit | sha256 trước = sau; audit high exit 0 | rc 0, `✓ Lockfile passes supply-chain policies`, `Lockfile is up to date`; sha256 `8d97b3a9…977d` trước = sau; audit high rc 0, `No known vulnerabilities found`; `playwright --version` 1.64.1 |
| typecheck ×4, lint, prettier be | rc 0 | be/fe-admin/fe-sso-test/e2e 4/4 rc 0; lint rc 0; `All matched files use Prettier code style!` |
| Unit be / fe-admin / fe-sso-test | ≥ 1369 / ≥ 1716 / 269 | **1369/1369** (69 suite), **1716/1716** (70 file), **269/269** (31 file). Verbose: `session-redis` 4 case + `serve-mjs-risk` 4 case fallback chạy, 0 skip (47/47) |
| Build, check:bundle, gen:api | rc 0; 0 hit; `schema.d.ts` không đổi | be/fe-admin/fe-sso-test rc 0; `check:bundle scanned 23 client files for 15 server env names … 0 hit(s)`; `gen:api` + `git diff --exit-code '*schema.d.ts'` rc 0; `styles.css` `a14194c2…` không đổi; `git status` trước = sau |
| Image smoke fe-admin | 20/20 (gồm 9d, 12c) | build rc 0; smoke rc 0, **20** dòng `ok` gồm `check 9d: /khac/%E0%A4%A => 400, CSP default-src 'none', nosniff` và `check 12c: Sentinel without SESSION_REDIS_USERNAME => exit 1, named, no value echoed`; image `vg-fea-t104:local` xoá theo tên; `docker ps -a` sau: chỉ 3 container `veyrigate-*` |
| Int FULL | ≥ 2566; Mailpit 220 trước | SMTP `220 … Mailpit ESMTP Service ready`; rc 0, **99/99 suite, 2566/2566** (1139 s, 08:04→08:23Z). `run56-tester` xanh trong lượt FULL ⇒ không cần chạy riêng (DEBT-730 không tái hiện) |
| E2E | 56 | **56 passed (13.0m)**, rc 0; log `set-cookie`/`idp_session`: 0 dòng |
| X3 (Playwright 1.64.1) | 42 | **42 passed (9.9m)**, rc 0, 0 ✘/failed/flaky; firefox 14 + webkit 14 đếm trực tiếp, chromium phần còn lại (log webserver chen dòng như run 102/103) |
| `mutate.mjs all` | 7/7 | **7/7** `expected red YES` (m1 1/53, m2 61/66, m2b 2/157, m2c 3/157, m2d 1/23, m3 17/21, m4 1/23); `be/dist sha256 before = after: true; mutant dirs left: 0` |
| Pentest on / off | must 272/272 | on: **must 272/272, should 1/1**, namespace clean, trap hits 0; evidence `pentest-20261201T085333Z.json` `ok true`, 273 check, `cleanupErrors []`. off (`--timing off`, evidence scratchpad): **must 272/272, should 1/1** |
| Mutation tay (tech-lead m1, m2, m4–m8) | mỗi mutant đỏ ≥ 1 | 9/9 đỏ (bảng dưới); mọi file sha256 sau khôi phục = trước |

## Mutation tay (sao lưu `scratchpad/g104/bak/`, thay đúng 1 match bằng `mut.mjs`, chạy test liên quan, chép lại, so sha256)

Baseline trước khi mutate: `pnpm -C be test:int federation.int-spec mailer.int-spec` ⇒ 169/169.

| Mutant | Thay đổi | Lệnh | Kết quả |
|---|---|---|---|
| m1 | `mfa-login.service.ts`: bỏ `sendAccountLinkedNotice(...)` nhánh MFA | `test:int federation.int-spec` | **3 failed**/167: `T1-1 MFA: 0 notice after…`, `T1-2 MFA with a recovery…`, `MFA: the mailer rejecting…` |
| m2a | `federation.service.ts`: gửi thư đầu khối `catch` (trước kiểm `DuplicateError`) | idem | **1 failed**: `nothing linked => no notice…` |
| m2b | `mfa-login.service.ts`: gửi thư đầu khối `catch` | idem | **1 failed**: `MFA, nothing linked => no notice: T1-8 email moved, T1-9 duplicate, T1-13 link error` |
| m4 | `account-linked-notice.ts`: bỏ `observeBackgroundWriteFailure('auth_mail')` | idem | **2 failed**: `no MFA/MFA: the mailer rejecting => still linked, auth_mail +1…` |
| m5 | `env.ts`: bỏ `\|\| … === "default"` | `vitest run env-matrix env.test session-redis` | **2 failed**/96 (env-matrix: case `default` refused + production build không `NODE_ENV`) |
| m6 | `redis.ts`: bỏ `enableTLSForSentinelMode: true` | idem | **1 failed**: `Sentinel, TLS on: TLS to the master/replicas…` |
| m7 | `serve.mjs`: `fetch: app.fetch` (bỏ wrapper) | `vitest run serve-mjs-risk` | **2 failed**/43: 2 case `bare app 400 … CSP 'none', nosniff, no-store, no-referrer` |
| m8 | `serve.mjs`: bỏ `if (res.headers.has("content-security-policy")) return res;` | idem | **1 failed**: `an app response that has a CSP is not touched (nonce kept, nothing added)` |

m3 bỏ theo tech-lead (mutant tương đương, D104.16).

## Lệnh đã chạy + output thực tế

Log đầy đủ ở scratchpad tester `…/scratchpad/g104/*.txt` (không commit).

| # | Lệnh | Output |
|---|---|---|
| 0 | `codegraph sync`; `docker ps -a`; cổng 3000/3300/3301/4000/4100/4400/5173/5273/5274/8443/18200; `be/.pentest-mutant-*`; `~/.vg-drill.lock`; sha256 file chạm | Done; chỉ 3 container `veyrigate-*`; mọi cổng trống, không kill gì; không mutant dir/lock |
| 1 | `pnpm install --frozen-lockfile`; `pnpm audit --audit-level high` | xem bảng |
| 2 | `pnpm -C {be,fe-admin,fe-sso-test,e2e} typecheck`; `pnpm lint`; `pnpm -C be exec prettier --check "src/**/*.ts" "test/**/*.ts"` | xem bảng |
| 3 | `pnpm -C be build`; `pnpm -C fe-admin build`; `pnpm -C fe-admin check:bundle`; `pnpm -C fe-sso-test build`; `pnpm -C fe-admin gen:api` + `git diff --exit-code -- '*schema.d.ts'` | xem bảng |
| 4 | `pnpm -C be test`; `pnpm -C fe-admin test`; `pnpm -C fe-sso-test test`; `vitest run serve-mjs-risk session-redis --reporter=verbose` | xem bảng |
| 5 | `docker build -f fe-admin/Dockerfile -t vg-fea-t104:local .`; `bash fe-admin/scripts/docker-smoke.sh vg-fea-t104:local`; `docker rmi vg-fea-t104:local` | build rc 0, smoke rc 0 (20 ok), `Untagged: vg-fea-t104:local`, `image_gone` |
| 6 | Mutation tay (bảng trên) | 9/9 đỏ, `restored_same=yes` ×9; `sha256sum -c` toàn bộ OK; `git status` = trước |
| 7 | SMTP banner; `timeout 2400 pnpm -C be test:int` | `Tests: 2566 passed, 2566 total` |
| 8 | `DEBUG=pw:webserver pnpm -C e2e e2e` (08:23→08:36Z) | `56 passed (13.0m)` |
| 9 | `DEBUG=pw:webserver pnpm -C e2e e2e:x3` (08:37→08:46Z) | `42 passed (9.9m)` |
| 10 | `node be/scripts/pentest/mutate.mjs all` (08:47→08:51Z) | 7/7 `expected red YES` |
| 11 | SMTP 220; `node be/scripts/pentest/pentest.mjs` (timing on) | `[178.7s] summary must 272/272, should 1/1; namespace clean true; trap hits 0` |
| 12 | `node be/scripts/pentest/pentest.mjs --timing off --evidence <scratchpad>/g104/off` | `[178.3s] summary must 272/272, should 1/1; namespace clean true; trap hits 0` |
| 13 | Grep evidence `*20261201T08*` + `off/`: JWT `eyJ….eyJ`, `$argon2`, `otpauth://`, `BEGIN … PRIVATE`, `Bearer <≥16>`, URI `scheme://user:pass@` | **0 hit** (rc 1) |
| 14 | Dọn | `docker ps -a` chỉ 3 container `veyrigate-*`; không `be/.pentest-mutant-*`; sha256 file chạm = bước 0; `git status` = trước + 8 file evidence |

## Test FAIL

Không có.

## File evidence mới chưa track (orchestrator commit khi đóng run)

- `docs/agile/sso-idp/runs/90-X6-pentest-signoff/evidence/pentest-20261201T085333Z.json` (chính thức, timing on, must 272/272).
- 7 file `pentest-mutant-20261201T084740Z.json`, `…084804Z`, `…084828Z`, `…084852Z`, `…084931Z`, `…084954Z`, `…085031Z`.
- Lượt `--timing off` nằm ở scratchpad tester.

## Coverage acceptance criteria

- [x] T1 DEBT-719 thư báo gắn danh tính: int `federation.int-spec` "run 104 T1" (8 case) + `mailer.int-spec` Mailpit (trong FULL 2566); unit `templates.spec` (be 1369); mutant m1/m2a/m2b/m4 đỏ.
- [x] T2 DEBT-701 Sentinel: unit env-matrix/env/session-redis (fe-admin 1716), `check:bundle` 15 tên 0 hit, image smoke 12c; mutant m5/m6 đỏ. Failover thật **chưa chạy** (D104.12 không duyệt).
- [x] T3 DEBT-724 header 400 trần: `serve-mjs-risk` 4 case fallback, image smoke 9d; mutant m7/m8 đỏ.
- [x] Gate D104.16 (trừ `test:sentinel`): frozen + audit, typecheck ×4, lint, prettier, build ×3, gen:api, smoke 20/20, int 2566, E2E 56, X3 42, pentest on/off 272/272, mutations 7/7.

## Coverage security invariants / risk matrix

| Chiều | Đã kiểm | Bằng chứng |
|---|---|---|
| State: link thành công (không MFA / MFA TOTP / recovery) | đúng 1 thư tới email DB | int (a), T1-1, T1-2; m1 đỏ |
| State: không link (Duplicate, user_mismatch, email đổi, link error, provision) | 0 thư | int (b)/(j)/T33-4/provision, T1-8/T1-9/T1-13; m2a/m2b đỏ |
| State: replay vé/link | vẫn đúng 1 thư | int (f)/T1-6 |
| Dependency: mailer reject | vẫn linked, FI còn, `auth_mail` +1, log cố định không email/sub | int 2 nhánh; m4 đỏ |
| Exposure: thân thư | không email/`providerId`/cookie; HTML escape; link `/account/sessions` | int + Mailpit + unit templates |
| Credential/config: prod Sentinel user `default`/thiếu user/password/TLS | boot fail, message không in giá trị | env-matrix; smoke 12c; m5 đỏ |
| Transport: TLS on | `tls` + `sentinelTLS` + `enableTLSForSentinelMode`, không `rejectUnauthorized:false` | session-redis; m6 đỏ |
| Input: percent-encoding hỏng | 400 có CSP `'none'`, nosniff, no-store, no-referrer; asset giữ `immutable`; response có CSP nonce không bị ghi đè | serve-mjs-risk; smoke 9d; m7/m8 đỏ |
| Authz/CSRF/IDOR/injection toàn hệ thống | không hồi quy | pentest 272/272 on/off; mutate 7/7 |
| Exposure: evidence/log | 0 secret; 0 `set-cookie`/`idp_session` trong log E2E | #13, #8 |
| Dependency: failover Sentinel thật | **chưa kiểm** (D104.12 không duyệt) — đã ghi ở DEBT-701/runbook | — |

## Quan sát (không chặn)

- `run56-tester` L6 (DEBT-730) không đỏ ở lượt FULL này.
- Không mở DEBT mới.
