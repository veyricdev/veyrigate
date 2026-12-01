# Test Report — 2026-12-01 (run 102 federation-account, gate tester D102.16–D102.18)

## Kết quả: PASS

Lượt tester trước (2026-11-27) bị ngắt giữa chừng, không có report; lượt này chạy lại toàn bộ gate. Tester thêm 1 int case (T2-11b) vì mutation (b1) sống sót, nên int FULL là **2557** (2556 + 1).

| Gate | Kỳ vọng | Thực tế |
|---|---|---|
| frozen-lockfile, audit high | exit 0, lockfile không đổi | exit 0; sha256 `b7e4295c…` trước = sau; `No known vulnerabilities found` |
| typecheck ×4, lint, prettier be | exit 0 | 4/4 exit 0; lint 0 error/warning; prettier `All matched files use Prettier code style!` |
| Unit be / fe-admin / fe-sso-test | 1365 / 1669 / 269 | **1365/1365** (69 suite), **1669/1669** (69 file), **269/269** (31 file) |
| Build be, fe-sso-test | exit 0 | exit 0; `git status` trước = sau |
| Int FULL | 2556 | **2556/2556** (99 suite) trên code dev; sau khi thêm T2-11b **2557/2557** (99 suite) |
| E2E (Playwright 1.64.1) | 56 | **56 passed** (14.0m), gồm `federation: Google-only account confirms with Google on /account/sessions` |
| X3 | 42 | **42 passed** (9.9m), chromium/firefox/webkit 14/14/14 |
| `mutate.mjs all` | 7/7 | **7/7** đỏ đúng; m2 61/66 gồm 3 id `SESS-CSRF-auth-google-reauth-*`; `be/dist` sha256 trước = sau |
| Pentest timing on / off | must 272/272 | **272/272, should 1/1** cả hai; 273 check, 0 fail, `cleanupErrors []` |
| Mutation thủ công (a)(b)(c) | đỏ | (a2)(a3)(b2)(c1)(c2) đỏ; (b1) sống sót, đã thêm T2-11b nên giờ đỏ; (a1) sống sót, xem mục FAIL/Quan sát (DEBT-723) |

## Bước 0: kiểm src không còn mutation sót

- `git diff be/src`: các guard còn nguyên như senior đã review.
  - `mfa-login.service.ts` `complete` chỉ gọi `identities.link` khi `link.userId === userId`, sau mã đúng, sau khi `DEL` vé thắng, sau `establish` và re-check lock/`pwdFp`/`enrolledAt`.
  - `federation.service.ts` `callback` rẽ `record.kind === 'reauth'` sau state, binding và `iss`. `reauthCallback` kiểm `sha256(cookie) === sessionRef`, phiên sống cùng `userId`, FI `(google, sub)` của đúng user, và user không bị khoá.
  - `REAUTH_RETURN_TO` chỉ gồm `/account/sessions` và `/account/mfa`.
  - `startReauth` chỉ nhận Google, từ chối tài khoản có mật khẩu, và đòi FI Google.
- Ba file có mtime sau delta senior (16:40): `federation.int-spec.ts` (17:09), `mfa-login.service.ts` (17:09) và `federation.service.ts` (17:11). Đó là dấu vết hoàn tác mutation của lượt trước. Lượt trước để lại `diff-before.patch` (16:41) và `diff-after.patch` (17:11) trong scratchpad, và hai file này giống hệt nhau. **`git diff -- be/scripts/pentest/checks.mjs be/src be/test e2e/tests` hiện tại trùng từng byte với `diff-before.patch` 16:41**, chụp ngay sau delta senior. Vậy không có mutation sót.
- Không có file backup/tạm trong cây. `git status` chỉ có các file trong log, cùng `e2e/tests/support/redis.ts`, `.mcp.json` và thư mục run.

## Lệnh đã chạy + output thực tế

Log đầy đủ nằm ở scratchpad tester `…/scratchpad/g102/*.txt` (không commit).

| # | Lệnh | Output thực tế |
|---|---|---|
| 0 | `codegraph sync`; `docker ps -a`; SMTP banner; cổng; `~/.vg-drill.lock`; `be/.pentest-mutant-*`; sha256 | Done. Chỉ có 3 container `veyrigate-redis/mongo/mailpit-1`. `220 d34120f10a43 Mailpit ESMTP Service ready`. Các cổng 3000/3300/4000/4100/4400/5173/5273/5274/8443/4987–4990/18200 đều trống, không kill gì. Không có lock, không có mutant dir. sha256 `mfa-login.service.ts` `a6d462cd…`, `federation.service.ts` `6d69ebe0…` |
| 1 | `pnpm install --frozen-lockfile`; `pnpm audit --audit-level high`; `pnpm -C e2e exec playwright --version` | exit 0, `✓ Lockfile passes supply-chain policies`, `Lockfile is up to date`; audit exit 0 `No known vulnerabilities found`; `Version 1.64.1` |
| 2 | `pnpm -C {be,fe-admin,fe-sso-test,e2e} typecheck`; `pnpm lint`; `pnpm -C be exec prettier --check "src/**/*.ts" "test/**/*.ts"` | 4/4 exit 0; lint exit 0, grep error/warning = 0; prettier OK |
| 3 | `pnpm -C be test`; `pnpm -C fe-admin test`; `pnpm -C fe-sso-test test` | be `Test Suites: 69 passed`, `Tests: 1365 passed, 1365 total`; fe-admin `Test Files 69 passed (69)`, `Tests 1669 passed (1669)`; fe-sso-test `Test Files 31 passed (31)`, `Tests 269 passed (269)` |
| 4 | `pnpm -C be build`; `pnpm -C fe-sso-test build` | exit 0 / 0; có `be/dist/main.js`; `git status` trước = sau |
| 5 | SMTP 220; `timeout 40m pnpm -C be test:int` (01:49→02:07Z) | exit 0, `Test Suites: 99 passed`, **`Tests: 2556 passed, 2556 total`**, `Time: 1062.18 s` |
| 6 | `DEBUG=pw:webserver timeout 40m pnpm -C e2e e2e` (02:07→02:21Z) | exit 0, **`56 passed (14.0m)`**, 0 failed/flaky; `ok 30 [chromium] › federation.spec.ts:200:1 › federation: Google-only account confirms with Google on /account/sessions (run 102, DEBT-622) => signs the other session out (5.9s)`; access log `request completed` 1305 dòng, dòng chứa `set-cookie`/`idp_session`: **0** |
| 7 | `DEBUG=pw:webserver timeout 30m pnpm -C e2e e2e:x3` (02:21→02:31Z) | exit 0, **`42 passed (9.9m)`**. Đếm `ok N [project]` được firefox 14, webkit 14, chromium 5; 9 dòng chromium đầu bị log webserver chen vào giữa dòng. Theo cấu trúc (ok 1–14 chromium, 15–28 firefox, 29–42 webkit) là 14/14/14 |
| 8 | Mutation thủ công, xem mục riêng dưới | (a1) sống sót, (a2)(a3) đỏ; (b1) sống sót → thêm T2-11b → đỏ; (b2) đỏ; (c1)(c2) đỏ; sha256 sau khôi phục = trước |
| 9 | `pnpm -C be exec prettier --check test/federation.int-spec.ts`; `eslint`; `typecheck`; `pnpm -C be test:int federation` | prettier OK; eslint rc 0; tc rc 0; **`Tests: 159 passed, 159 total`** (158 + T2-11b) |
| 10 | sha256 cây `be/dist` (bỏ `.map`); `timeout 40m node be/scripts/pentest/mutate.mjs all` (02:38→02:42Z) | trước = sau `d41eafc0ed23b79d`. m1 1/53 `OAUTH-PKCE-plain`; m2 **61/66** (run 101: 58/63, +3 = `SESS-CSRF-auth-google-reauth-missing/wrong/other`); m2b 2/157; m2c 3/157; m2d 1/23 `INJ-TEMPLATE-reflect`; m3 17/21 IDOR cross-tenant; m4 1/23 `CONTRACT-REQID-untrusted`; cả 7 `expected red YES`; `be/dist sha256 before = after: true; mutant dirs left: 0; git status new entries (besides mutant evidence): none` |
| 11 | SMTP 220; `timeout 25m node be/scripts/pentest/pentest.mjs` (timing on, lượt chính thức, 02:42→02:45Z) | exit 0, **`summary must 272/272, should 1/1; namespace clean true; trap hits 0`**. Evidence `pentest-20261201T024533Z.json`: `ok true`, 273 check, 0 fail, `cleanupErrors []`. `SESS-CSRF-auth-google-reauth-{missing,wrong,other}` pass `{"status":403,"stateUnchanged":true}`. `SESS-ROUTELIST` `{"source":76,"harness":76,"missing":[],"extra":[]}`. `HYG-ACCESSLOG` `accessLines 2467, responses 2456, logged 2456`, `POST /login 518/518`, `POST /token 38/38`. `HYG-BELOG` 0 violation. `HYG-SMTP-AFTER` "220" |
| 12 | `timeout 15m node be/scripts/pentest/pentest.mjs --timing off --evidence <scratchpad>/g102/off` (→02:48Z) | exit 0, **`summary must 272/272, should 1/1; namespace clean true; trap hits 0`**; 273 check, 0 fail; 3 id reauth pass; `SESS-ROUTELIST` 76/76; `HYG-ACCESSLOG` `727/716/716` (`POST /login 90/90`, `POST /token 38/38`) |
| 13 | Grep evidence `*20261201*` + `off/*`: JWT `eyJ….eyJ`, `$argon2`, `otpauth://`, `BEGIN … PRIVATE`, `Bearer <≥16>`, URI `scheme://user:pass@` | **0 hit** (grep rc=1) |
| 14 | `timeout 40m pnpm -C be test:int` sau khi thêm T2-11b (02:48→03:07Z) | exit 0, `Test Suites: 99 passed`, **`Tests: 2557 passed, 2557 total`**, `Time: 1116.78 s` |
| 15 | Dọn (03:08Z) | `docker ps -a` chỉ có 3 container `veyrigate-*`. Không có `be/.pentest-mutant-*`. Lockfile `b7e4295c…` không đổi. `git diff be/src` trùng từng byte với snapshot senior (16:41). `git status` chỉ thêm 8 file evidence json (dưới) và các thay đổi tester (`federation.int-spec.ts` T2-11b, `backlog.md` DEBT-723, run docs) |

### Mutation thủ công (D102 tester)

Cách làm: sao lưu `mfa-login.service.ts` và `federation.service.ts` vào `scratchpad/g102/bak/`, sửa bằng thay chuỗi chính xác (script kiểm đúng 1 match), chỉ chạy `pnpm -C be test:int federation -t "<T1|T2>"`, rồi chép lại bản sao. sha256 sau mỗi lần khôi phục = trước (`a6d462cd…` / `6d69ebe0…`).

| Mutant | Thay đổi | Kết quả |
|---|---|---|
| a1 | `complete`: `if (link.userId !== userId)` ⇒ `if (false)` | **sống sót**: T1 `12 passed`. Xem DEBT-723 |
| a2 | `completeLink`: `sameUser = true` (lớp 1, luôn ghi intent) | **đỏ**: T1-8 (`hexists(mfa_pend…, 'link')` Expected 0) |
| a3 | a1 + a2 (bỏ cả hai lớp) | **đỏ**: T1-8 (Expected 0, Received 1) |
| b1 | `reauthCallback`: bỏ `constantTimeEqual(sha256(cookie), record.sessionRef)` (chỉ giữ `cookies.session`) | trước khi thêm test: **sống sót**, T2 19/19. Sau khi thêm **T2-11b**: **đỏ** (1 failed: T2-11b) |
| b2 | `reauthCallback`: `if (!session \|\| session.userId !== record.userId)` ⇒ `if (false)` | **đỏ**: T2-11, T2-12 |
| c1 | `reauthReturnTo`: `REAUTH_RETURN_TO.has(value)` ⇒ `value.startsWith('/')` | **đỏ**: T2-6, T2-9 |
| c2 | `reauthReturnTo`: ⇒ `value.startsWith('/account/')` | **đỏ**: T2-9 |

## Test FAIL

Không có test đỏ trên code dev. Mutation thủ công phát hiện hai chỗ thiếu sức bắt:

- **(b1) binding `sessionRef` ở callback reauth chưa có test** (invariant D102.10 (1)). T2-11 dùng phiên của user khác, nên `session.userId !== record.userId` bắt được kể cả khi bỏ so khớp `sessionRef`. Chưa có case nào mang **phiên khác của cùng user** tới callback. Tester đã thêm `T2-11b (tester) callback carrying a SIBLING session of the SAME user => session_mismatch (sessionRef binding), no mark for either` vào `be/test/federation.int-spec.ts`. Case này xanh trên code dev, đỏ với mutant b1. Code sản phẩm đúng, không cần trả dev.
- **(a1) lớp phòng thủ thứ 2 `link.userId !== userId` trong `complete` không có test riêng.** Qua HTTP không đi tới được lớp này: `completeLink` chỉ ghi intent khi `result.pending.userId === pending.userId`, và intent nằm trong hash Redis do server ghi. Invariant "đổi user giữa chừng ⇒ 0 FI" vẫn có test end-to-end bắt được (a2, a3 đỏ). Đây không phải bypass, nên không FAIL. Ghi **DEBT-723** 💭: thêm unit test cho vé mang intent lệch user.

## File evidence mới chưa track (để orchestrator commit nếu đóng run)

- `docs/agile/sso-idp/runs/90-X6-pentest-signoff/evidence/pentest-20261201T024533Z.json`: lượt chính thức, timing on, must 272/272.
- 7 file `pentest-mutant-20261201T023901Z.json`, `…023925Z`, `…023948Z`, `…024011Z`, `…024101Z`, `…024123Z`, `…024201Z`.
- File `.log` tương ứng bị `.gitignore`. Lượt `--timing off` nằm ở scratchpad tester.

## Coverage acceptance criteria (D102.16–D102.18)

- [x] T1 int ≥ 12 + sửa AC9: 12 `it` phủ 14 mục ma trận tech-lead (T1-1 là AC9 đổi kỳ vọng; T1-10/11/12 gộp một `it`), `federation.int-spec.ts:2244–2477`
- [x] T2 int ≥ 16: 19 `it` của dev (T2-1…T2-18 + T2-2b) + T2-11b của tester = 20, `federation.int-spec.ts:2478+`
- [x] Int FULL ≥ 2526 + mới: 2556 (code dev), 2557 (sau T2-11b); phần mới xanh nhiều lần (FULL ×2, `federation` 159/159, `-t T2` ×1 xanh)
- [x] E2E 56 (+1 T2 Google-only), không host ngoài localhost (guard trong spec)
- [x] X3 42 (Playwright 1.64.1)
- [x] Pentest: `ROUTES` + case CSRF ⇒ SESS-ROUTELIST 76/76, must **272/272** on/off (= 269 + 3 id `SESS-CSRF-auth-google-reauth-*`, khớp điều khoản D102.17)
- [x] `mutate.mjs all` 7/7
- [x] Typecheck ×4, lint, prettier, unit be 1365 / fe-admin 1669 / fe-sso-test 269, build be + fe-sso-test, audit high, frozen lockfile

## Coverage security invariants / risk matrix

| Chiều | Đã kiểm | Bằng chứng |
|---|---|---|
| Identity: other user (T1 đổi chủ email giữa callback và POST) | vé không có intent, 0 FI cho cả hai | T1-8; mutation a2/a3 đỏ |
| Identity: other user / sibling session (T2) | `session_mismatch`, không có dấu cho ai | T2-11 (user khác), **T2-11b** (cùng user, phiên khác; mutation b1 đỏ), T2-12 (phiên bị huỷ); b2 đỏ |
| Credential: TOTP sai, mã khôi phục, vé hết hạn hoặc dùng lại | sai ⇒ 400/restart, 0 FI; recovery hợp lệ; hết hạn/replay ⇒ 0 FI thêm | T1-2/3/4/5/6 |
| Authorization: FI Google của user khác / sub lạ trùng email | `identity_mismatch`, không tạo user/FI/pending | T2-3, T2-4 |
| Authorization: tài khoản có mật khẩu / GitHub / không có FI Google | từ chối trước khi tạo state | T2-7, T2-8 |
| Input: `returnTo` (`//evil`, `https://evil.example`, `/authorize?…`, `/account/sessions/../x`, `/account/apps`), query callback | luôn về `/account/sessions`; query bị bỏ qua | T2-9; mutation c1/c2 đỏ |
| State: replay state, thiếu hoặc lạ `idp_fed`, state login ↔ reauth | 400, state bị đốt; `kind` lấy từ record | T2-10; review |
| State: đồng thời | 2 POST cùng vé ⇒ 1 phiên, 1 FI, 1 audit | T1-7 |
| State: lock / đổi mật khẩu / reset MFA giữa 2 bước | `failed`, 0 FI, không có phiên | T1-10/11/12; T2-13 (lock ⇒ 403 audit `locked`) |
| Credential freshness: `auth_time` cũ/thiếu; dấu ≤ 300 s, chỉ cho phiên đó; RP `max_age` không thấy dấu | `reauth_required`; TTL ≤ 300 s; phiên anh em vẫn phải reauth; `/authorize max_age=60` ⇒ `/login` | T2-2, T2-14, T2-15 |
| CSRF | thiếu/sai `_csrf` ⇒ 403, `fed_state:*` không đổi | T2-5; pentest 3 id on/off; mutate m2 đỏ 3 id |
| Dependency: `identities.link` lỗi (không phải duplicate); Redis ghi dấu lỗi | 500, phiên mới bị huỷ, không cookie, 0 FI; 500 không có thành công giả | T1-13, T2-17 |
| Request chain: provider `error=access_denied` ở chặng reauth | trang có link về `returnTo`, không có `/login?returnTo=/authorize` | T2-18; T2-2b (về `/account/mfa`) |
| Exposure: HTML `/login/mfa`, log, audit; evidence pentest; access log E2E | không có `providerId`/email pending; 0 hit secret; 0 dòng `set-cookie`/`idp_session` trong log E2E | T1-14; #13; #6 |
| CSP | `form-action` thêm origin Google chỉ khi form được render | T2-1, T2-7/8; E2E Chromium xanh |

## Quan sát (không chặn)

- Probe `fed_state:*` của case pentest reauth dùng `jarA` (user có mật khẩu), nên nếu bỏ CSRF thì start vẫn trả `reauth_unavailable`. Probe vì vậy không có sức bắt riêng; status 403 mới là thứ bắt được (mutate m2 đỏ đúng 3 id). Senior đã ghi ở 💭, giữ nguyên.
- Lượt tester trước để lại kết quả mutation trong scratchpad (2026-11-27 17:07–17:11). Lượt này chạy lại độc lập toàn bộ, không dựa vào các kết quả đó.
