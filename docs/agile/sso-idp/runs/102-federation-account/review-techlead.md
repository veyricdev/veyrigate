# Tech Lead Review — 2026-11-27 (run 102, DEBT-633 + DEBT-622)

## Kết luận: PASS

Quyết định chính thức: D102.1–D102.19 cuối `tasks.md`. File này giữ bằng chứng, mô hình đe doạ và ma trận test.

## Kiến trúc đề xuất

Không đổi kiến trúc: modular monolith NestJS, không module mới, không dependency mới, không env mới, không redirect URI mới ở provider (T2 dùng lại `/auth/:provider/callback`).

- **T1 (a)**: ý định liên kết đi trong vé MFA (`mfa_pend:*`), liên kết thực hiện trong `MfaLoginService.complete` sau mọi re-check của bước 2.
- **T2**: chặng Google "reauth" gắn với phiên hiện tại: `POST /auth/google/reauth` (CSRF) ⇒ Google `max_age=0` + kiểm `auth_time` ⇒ callback chung rẽ nhánh theo `kind` của state ⇒ dấu `sess_reauth:{ref}` 300 s mà chỉ các trang `/account/*` đọc.

## Bằng chứng khảo sát code (CodeGraph sync 2026-11-27)

| Chỗ | File:line | Nhận xét |
|---|---|---|
| `/auth/link` POST | `be/src/modules/federation/federation.controller.ts:217-248` | limiter `federation` + `login`(email pending) trước consume; nhánh `mfa` đặt cookie vé, 303 `/login/mfa` |
| `completeLink` | `be/src/modules/federation/federation.service.ts:314-375` | consume pending trước, binding, `auth.login(pending.email)`, nhánh MFA (336-341) hiện KHÔNG liên kết; nhánh thường kiểm `session.userId === pending.userId` (345) rồi `identities.link`, `DuplicateError` ⇒ `not_linked` |
| Vé MFA | `be/src/modules/mfa/mfa-login.service.ts:117-141` (start), `250-372` (complete) | hash Redis TTL 300 s cố định; reserve user 10/900 s; CAS mã; `DEL` 1 người thắng; `establish`; re-check lock/`pwdFp`/`enrolledAt` (308-325) rồi audit |
| Bước 2 HTTP | `be/src/modules/ui/mfa.controller.ts:108-155` | CSRF identity = cookie vé; `signed_in` ⇒ 303 `safeReturnTo` |
| Start federation | `federation.service.ts:123-150` | cần context `/authorize` kind `login`; GitHub + `reauthAfter` ⇒ `reauth_required` (DEBT-183) |
| Callback | `federation.service.ts:152-267` | consume state trước, binding constant-time, `iss` Google; `resolveUser` có thể provision/link-pending ⇒ nhánh reauth KHÔNG được đi qua đây |
| Google reauth | `federation.client.ts:43-62` (`max_age`), `143-149` (`auth_time` ≥ reauthSince − 60 s, thiếu ⇒ `reauth_required`) | tái dùng nguyên vẹn |
| State store | `federation-state.store.ts:11-21, 67-86` | `SET NX PX` 10', consume Lua GET+DEL |
| Reauth `/account/*` | `be/src/modules/ui/ui-session.helper.ts:95-140`; `account.controller.ts:331-387`; `mfa.controller.ts:315-334, 427-441` | `fresh = authTime ≥ now − 300 s`; không mật khẩu + không fresh ⇒ thông báo DEBT-622 |
| Cookie | `sessions/session.cookie.ts:47`, `csrf.service.ts:35` | SameSite=Lax ⇒ phiên + `idp_fed` đi theo điều hướng top-level GET từ Google về callback |
| CSP | `common/http/csp.ts:49-65` | `formAction` thêm origin; DEBT-084: Chromium áp `form-action` cho chuỗi redirect sau POST ⇒ form POST tới `/auth/google/reauth` (302 sang Google) cần origin Google trong `form-action` |
| Pentest | `be/scripts/pentest/checks.mjs:338-352` (`ROUTES`, SESS-ROUTELIST so với `@Get/@Post` nguồn), `472-495` (ma trận CSRF) | route mới phải vào cả hai |
| Test có sẵn | `be/test/federation.int-spec.ts:1289-1423` (reauth F8), `1500-2128` (linking), `2204` (AC9 run 89 — kỳ vọng sẽ đổi); `be/test/run88-account-sessions.int-spec.ts:249,471`; E2E `e2e/tests/federation.spec.ts` (mock Google có `auth_time`), `e2e/tests/account-self-service.spec.ts:111-140` (helper lùi `authTime` trong Redis E2E) |

## Cổng security design

### T1 — liên kết khi đã bật MFA
- **Tài sản / actor / trust boundary**: tài sản = quyền đăng nhập vào tài khoản cục bộ qua một danh tính ngoài mới (gắn FI = cửa sau vĩnh viễn). Actor: chủ tài khoản; kẻ có mật khẩu nhưng không có yếu tố 2; kẻ điều khiển một tài khoản Google có cùng email đã xác minh. Boundary: callback provider ⇒ pending link (Redis, gắn `idp_fed`) ⇒ `POST /auth/link` (mật khẩu) ⇒ vé MFA (cookie `__Host-idp_mfa`) ⇒ `POST /login/mfa`.
- **Invariant**: FI chỉ được ghi khi trong cùng trình duyệt đã chứng minh **mọi** yếu tố đang bật của đúng tài khoản sở hữu email lúc callback; không có trạng thái trung gian nào có FI mà chưa qua bước 2. Chuyển trạng thái: pending(consumed ở POST link) ⇒ vé(link intent, 300 s, single-use) ⇒ [mã đúng ∧ DEL thắng ∧ establish ∧ re-check] ⇒ FI + audit; mọi nhánh khác ⇒ không FI.
- **Abuse cases**: replay vé (DEL 1 lần) ⇒ test; sai TOTP ×5 ⇒ vé bị xoá, intent mất; mã khôi phục ⇒ hợp lệ (D102.4); đổi user giữa chừng (email chuyển chủ giữa callback và POST) ⇒ `result.pending.userId !== pending.userId` ⇒ vé không intent; đua danh tính (FI gắn user khác giữa POST link và bước 2) ⇒ `DuplicateError` ⇒ không liên kết; lock/đổi mật khẩu/reset MFA giữa 2 bước ⇒ re-check có sẵn huỷ phiên trước khi link; tiêm intent từ request ⇒ không thể (field chỉ do server ghi từ pending đã consume); 2 POST song song cùng vé ⇒ 1 thắng.
- **Failure semantics**: Redis lỗi khi ghi vé ⇒ 5xx, pending đã consume (như hiện tại), không FI; Mongo lỗi ở `identities.link` (không phải duplicate) ⇒ revoke phiên mới, 5xx, không cookie (fail-closed); audit lỗi sau link ⇒ như các luồng khác (ném, FI đã có — chấp nhận, cùng ngữ nghĩa nhánh không MFA).
- **Exposure**: `providerId`/email chỉ ở Redis hash; không trong URL, HTML `/login/mfa`, log (mã cố định `user_mismatch`/`duplicate`), audit (chỉ `provider`, `mfa`).

### T2 — xác thực lại bằng Google cho `/account/*`
- **Tài sản / actor / boundary**: tài sản = quyền huỷ phiên/thiết bị tin cậy, bật/tắt MFA (cần "xác thực lại ít nhất một yếu tố", D88.18/ASVS 7.5.2). Actor: chủ tài khoản; người cầm trình duyệt đang đăng nhập (mối đe doạ chính của reauth); kẻ CSRF; kẻ có tài khoản Google khác. Boundary: phiên IdP ⇒ state Redis ⇒ Google ⇒ callback.
- **Invariant**: dấu `sess_reauth:{ref}` chỉ tồn tại khi Google chứng minh một lần đăng nhập **mới** (`auth_time` ≥ start − 60 s) của **đúng** danh tính Google đã gắn với **đúng** user của **đúng** phiên đã bắt đầu chặng (sessionRef + binding). Dấu không đổi `authTime`/`amr`/`mfaAt`; không tạo/xoay phiên; không bao giờ tạo user hay FI.
- **Abuse cases**: CSRF start ⇒ `CsrfGuard` (identity phiên); state replay ⇒ consume single-use; state của luồng login dùng cho reauth và ngược lại ⇒ `kind` trong record server quyết định; trình duyệt khác/kẻ cấy phiên khác ⇒ `sessionRef`+binding; Google SSO đang mở trên máy (người cầm máy) ⇒ `max_age=0` + `auth_time` mới bắt buộc; GitHub không ép được ⇒ từ chối; Google sub lạ có email trùng ⇒ không auto-link/không provision (`identity_mismatch`); phiên bị huỷ/user bị khoá giữa chặng ⇒ từ chối; open redirect ⇒ `returnTo` tập chính xác lưu server-side; dấu dùng cho phiên khác ⇒ khoá theo `ref`; leo sang `max_age` của RP/cổng admin ⇒ dấu không thấy ở `/authorize`.
- **Failure semantics**: Google timeout/5xx ⇒ `provider_unavailable` 502, không dấu; Redis lỗi ghi/đọc dấu ⇒ 5xx (không coi như fresh); Mongo lỗi đọc FI/user ⇒ 5xx; tất cả fail-closed.
- **Exposure**: state/`code` chỉ trong URL provider như luồng login (đã có); response không chứa email/sub; audit chỉ reason + `provider` + `via`.

## Điểm mạnh
- Phạm vi gọn, đúng hai DEBT; bối cảnh run 89 (D89.14) đã chừa đúng chỗ nối (`LinkOutcome.mfa`).
- Hạ tầng tái dùng được gần như toàn bộ: vé MFA có re-check sau `establish`, Google reauth đã có `max_age` + kiểm `auth_time`, binding `idp_fed`, CSRF guard, harness pentest liệt kê route.
- Ràng buộc trong `tasks.md` (pentest giữ 269, không dependency, không dò email) rõ ràng.

## Vấn đề (bắt buộc sửa nếu REJECT)
Không có (PASS). Các điểm thiết kế đề xuất gốc trong `tasks.md` đã được chỉnh bằng D102.x:
- [x] T2 đề xuất `/login?reauth=1&returnTo=/account/...` ⇒ thay bằng `POST /auth/google/reauth` gắn phiên (D102.7) vì `/login` bỏ qua form khi có phiên, nút social cần context `/authorize`, và returnTo của `/login` rộng.
- [x] Thiếu chi tiết CSP `form-action` cho POST ⇒ redirect Google (D102.13) — nếu bỏ sót, Chromium chặn, E2E sẽ đỏ.
- [x] Thiếu ràng buộc "không đổi `authTime`" ⇒ D102.11 (tránh reauth một yếu tố làm "tươi" phiên MFA cho `max_age` của RP).

## Test bắt buộc (D102.16)

### T1 — int (≥ 12 mới + sửa AC9 `federation.int-spec.ts:2204`)
1. Happy TOTP: `POST /auth/link` đúng mật khẩu ⇒ 303 `/login/mfa`, 0 FI, 0 phiên; TOTP đúng ⇒ 1 FI, `ACCOUNT_LINKED {provider, mfa:'totp'}`, `amr [pwd,otp,mfa]`, resume ⇒ code; lần Google sau ⇒ vé MFA trực tiếp (không trang link).
2. Mã khôi phục ⇒ liên kết, `MFA_RECOVERY_USED` + `ACCOUNT_LINKED {mfa:'recovery'}`.
3. TOTP sai 1 lần ⇒ 400, 0 FI; đúng sau đó ⇒ liên kết (vé còn).
4. TOTP sai 5 lần ⇒ `restart`, 0 FI; `POST /auth/link` lại ⇒ trang generic (pending đã consume).
5. Vé hết hạn (xoá key / TTL) ⇒ 0 FI.
6. Replay `POST /login/mfa` sau thành công ⇒ `expired`, vẫn đúng 1 FI, 1 `ACCOUNT_LINKED`.
7. 2 POST song song cùng vé, mã đúng ⇒ đúng 1 phiên, 1 FI.
8. Email chuyển sang user khác giữa callback và POST link (user mismatch) ⇒ sau bước 2 đăng nhập user đó, 0 FI cho cả hai.
9. FI cùng `(provider, providerId)` được gắn user khác giữa POST link và bước 2 ⇒ đăng nhập, trang "could not be linked", không `ACCOUNT_LINKED`.
10. Khoá tài khoản giữa 2 bước ⇒ `failed`, 0 FI.
11. Đổi mật khẩu giữa 2 bước (`pwdFp`) ⇒ `failed`, 0 FI.
12. Reset + enroll lại MFA giữa 2 bước ⇒ `failed`, 0 FI.
13. `identities.link` ném lỗi không phải duplicate ⇒ 5xx, phiên mới chết, không cookie phiên, 0 FI.
14. Exposure: HTML `/login/mfa`, log, audit không chứa `providerId`/email pending.

### T2 — int (≥ 16 mới, file mới gợi ý `be/test/run102-federation-account.int-spec.ts`, mock provider như `federation.int-spec.ts`)
1. Happy: user chỉ Google, phiên lùi 6' ⇒ `/account/sessions` có form `/auth/google/reauth` + CSP `form-action` gồm origin Google; POST ⇒ 302 provider có `max_age=0`, `nonce`, `code_challenge_method=S256`; callback `auth_time` mới ⇒ 302 `/account/sessions`; huỷ phiên khác ⇒ 303 thành công; `authTime`/`amr`/ref phiên không đổi.
2. `auth_time` cũ (< start − 60 s) hoặc thiếu ⇒ trang lỗi, không dấu, huỷ vẫn 400.
3. Google sub của user khác ⇒ `identity_mismatch` audit, không dấu, phiên không đổi.
4. Google sub lạ, email = email user ⇒ từ chối; 0 User mới, 0 FI mới, không pending link.
5. Thiếu/sai `_csrf` ⇒ 403, số key `fed_state:*` không đổi.
6. Không phiên ⇒ không tạo state (redirect `/login` hoặc trang lỗi), không 5xx.
7. Tài khoản có mật khẩu ⇒ từ chối, không state.
8. `github` ⇒ `reauth_required`, không state; user không có FI Google ⇒ từ chối, không state.
9. `returnTo` `//evil`, `https://evil.example`, `/authorize?request_id=x`, `/account/sessions/../x`, `/account/apps` ⇒ đích `/account/sessions`; `returnTo` trong query callback bị bỏ qua.
10. State replay ⇒ 400; thiếu/khác `idp_fed` ⇒ 400.
11. Callback với cookie phiên khác (đăng xuất rồi đăng nhập user khác cùng trình duyệt) ⇒ `session_mismatch` audit, không dấu cho phiên mới.
12. Phiên bị huỷ giữa start và callback ⇒ từ chối, không dấu.
13. User bị khoá giữa chặng ⇒ `locked` audit, không dấu.
14. Dấu hết hạn sau 300 s (clock/TTL) ⇒ lại cần reauth; phiên khác cùng user không hưởng dấu.
15. Sau dấu, `/authorize` với `max_age=60` trên phiên đó ⇒ vẫn đòi đăng nhập (không `authTime` mới).
16. User chỉ Google đã bật MFA: dấu + TOTP ⇒ `/account/mfa/disable` thành công; dấu không TOTP ⇒ 400.
17. Redis lỗi khi ghi dấu ⇒ 5xx, không thành công giả.
18. `error=access_denied` từ Google ở chặng reauth ⇒ trang lỗi có link về `returnTo`, không link `/login?returnTo=/authorize…`.

### E2E (+1 ⇒ 56)
User chỉ Google (mock), lùi `authTime` 6' bằng helper Redis của `account-self-service.spec.ts`, "Confirm with Google" ⇒ mock ⇒ về `/account/sessions` ⇒ huỷ phiên khác thành công; mọi request ở localhost (guard host như `federation.spec.ts`); không in URL.

### Pentest (D102.17)
`ROUTES` + 1 case ma trận CSRF; must 269/269 on/off.

## Đề xuất (không bắt buộc)
- Trang `/login/mfa` khi vé có intent: một dòng "After this step, your Google account will be linked." (không chứa email/sub).
- **DEBT-719** (đã thêm `backlog.md`): thư thông báo khi gắn danh tính federation mới.
- Không cần người dùng chốt chính sách: liên kết vẫn đòi đủ yếu tố đang bật; reauth vẫn "ít nhất một yếu tố" (D88.18). Tài khoản chỉ GitHub không mật khẩu giữ hạn chế (DEBT-183), có lối thoát đặt mật khẩu qua `/forgot`.
