# Senior Review — 2026-11-27 (run 102, DEBT-633 + DEBT-622)

## Kết luận: PASS

Không có 🔴. Các 🟡 chưa sửa đã vào `backlog.md` (DEBT-721, DEBT-722). DEBT-720 có sẵn: nên sửa ngay trong run này vì rẻ và đang làm đỏ cổng, nhưng không chặn PASS (lý do ở mục "Int FULL").

## Tổng quan

Diff gọn, bám sát D102.1–D102.19. Hai đường nhạy cảm đều đặt quyết định ở server:
- T1: ý định liên kết chỉ được ghi vào vé MFA từ pending link đã consume (`federation.service.ts` nhánh `result.kind === 'mfa'`). `FederatedIdentity` chỉ được ghi trong `MfaLoginService.complete` sau khi mã đúng, `DEL` vé thắng, `establish` xong, re-check (lock/`pwdFp`/`enrolledAt`) qua, và `link.userId === userId`.
- T2: `kind` lấy từ record Redis, rẽ nhánh ngay sau consume + binding + `iss`. Nhánh reauth không bao giờ gọi `resolveUser`/`provision`/`establish`/`mfaLogin.start`.

Test int có sức bắt thật: 12 it cho T1, 18 cho T2. Chúng phủ replay, song song, đổi user, trùng danh tính, lỗi không phải trùng (500, không cookie), exposure, cross-session, revoke/lock giữa chặng, TTL dấu, `max_age` RP, Redis lỗi, `error=access_denied`. E2E có test mới chạy thật qua `AppModule`.

Tôi tự chạy lại `pnpm test:int federation.int-spec run84-email`: 178/178 xanh, gồm cả trường hợp federation chạy ngay trước run84.

## 🔴 Blocker
Không có.

## Security invariants / trust boundaries đã kiểm

- **T1, nguồn ý định**: `link = {userId, provider, providerId, email}` chỉ lấy từ `pending` (đã `consumeLink`, binding constant-time). Không có field nào từ form/query. Ý định nằm trong hash `mfa_pend:*`, chết cùng vé (TTL 300 s, `DEL` khi thắng hoặc khi sai 5 lần). Các trường hợp đều có test: replay (T1-6), song song (T1-7), sai 5 lần (T1-4), hết hạn (T1-5).
- **T1, đổi user giữa chừng**: `result.pending.userId !== pending.userId` thì vé không mang ý định (T1-8). Trong `complete` còn có thêm một lớp phòng thủ `link.userId !== userId`.
- **T1, thứ tự**: link nằm sau re-check, nên lock, đổi mật khẩu hay reset MFA giữa hai bước đều cho kết quả `failed` và 0 FI (T1-10/11/12). Gặp `DuplicateError` thì vẫn đăng nhập, không liên kết, render trang "could not be linked" (T1-9). Lỗi khác thì `sessions.revoke(established.id)` rồi ném, kết quả là 500, không set cookie, 0 phiên, 0 FI (T1-13). Lúc này audit `AUTH_LOGIN_SUCCESS` chưa ghi, nên không có trạng thái nửa vời.
- **T1, audit/exposure**: `ACCOUNT_LINKED {provider, mfa:'totp'|'recovery'}` được ghi sau login success. HTML, log và audit không chứa sub hay email pending (T1-14).
- **T2, CSRF/identity**: `POST /auth/:provider/reauth` có `CsrfGuard`, identity lấy từ cookie phiên (T2-5, pentest `SESS-CSRF-auth-google-reauth-*`). Phiên đọc từ cookie, không đọc từ form. Không có phiên thì 303 `/login` và không tạo state (T2-6).
- **T2, kind confusion hai chiều**: state reauth không bao giờ đi vào nhánh login. Record cũ không có `kind` được coi là login: `start()` hiện vẫn ghi record không có `kind`, nên toàn bộ test login federation đang chạy chính đường tương thích này. Ngược lại, state login không thể tạo dấu, vì chỉ `record.kind === 'reauth'` mới tới `markReauthenticated`. Không có endpoint nào nhận state theo kiểu do client chọn.
- **T2, ràng buộc**: `sha256(cookie phiên) === sessionRef` (constant-time), phiên sống, `session.userId === record.userId` (T2-11, T2-12). `(google, sub)` phải thuộc đúng user; sub lạ trùng email bị từ chối, không tạo user, FI hay pending (T2-3, T2-4). User bị khoá thì trả 403 và audit `locked` (T2-13).
- **T2, độ tươi**: `max_age=0`, `auth_time ≥ reauthAfter − 60 s`; thiếu hoặc cũ thì trả `reauth_required` (T2-2). GitHub bị từ chối trước khi có state (T2-8).
- **T2, phạm vi dấu**: `sess_reauth:{ref}` 300 s chỉ được đọc qua `UiSessionHelper.isFresh`, tức `reauth()` của `/account/*` và cờ render. `authTime`/`amr`/ref không đổi (T2-1). `/authorize max_age=60` vẫn bắt đăng nhập (T2-15). Phiên anh em không được hưởng dấu (T2-14). Tài khoản có mật khẩu không được nút và bị từ chối ở start (T2-7). `alwaysPassword` không đổi với tài khoản có mật khẩu (unit).
- **T2, returnTo**: dùng tập chính xác `{'/account/sessions','/account/mfa'}`, giá trị lưu server-side. `returnTo` trong query callback bị bỏ qua (T2-9).
- **T2, CSP**: chỉ thêm origin `authorizeUrl` Google (lấy từ registry) vào `form-action` khi form được render (T2-1, T2-7/8).
- **T2, fail-closed**: Redis lỗi khi ghi dấu thì 500 (T2-17). `isFresh` lỗi thì ném lỗi. `error=access_denied` hiện trang có link về `returnTo` (T2-18).
- **Rate limit**: `federation` theo IP + binding + `account = userId` ở start, theo IP + binding ở callback. Không lộ thông tin để dò email: từ chối diễn ra trước state, bằng trang cố định, chỉ với người đã có phiên.

### Lệch thiết kế của backend-dev: chấp nhận cả 6
1. Test nằm trong `federation.int-spec.ts`: hợp lý vì tái dùng mock và helper.
2. Mã lỗi `reauth_unavailable` và `reauth_failed`: cố định, generic, không làm lộ thông tin. Chấp nhận.
3. POST trả 303: đúng D95.15.
4. `@Optional()` trong `UiSessionHelper`: chấp nhận. Có đúng một provider `UiSessionHelper` (trong `UiModule`), và `UiModule` import cả `FederationModule` (export `FEDERATION_PROVIDERS`) lẫn `IdentityModule`, nên `/account/sessions` và `/account/mfa` dùng chung instance. E2E mới chứng minh wiring production. Nếu wiring hỏng thì nút biến mất, tức lệch về phía chặt, không mở bypass (xem 💭).
5. Helper Redis E2E dùng chung: chỉ di chuyển code, không đổi logic.
6. Bỏ dòng gợi ý ở `/login/mfa`: đây là đề xuất tuỳ chọn.

### Int FULL 2553/2555 (`run84-email`, DEBT-720)
- `run84-email.int-spec.ts:88-92` so `KEYS rl:*` trước và sau một request. Int chạy **tuần tự** (`jest.int.config.js`: `maxWorkers: 1`), nên không có "suite song song" như mô tả ở DEBT-720. Nguyên nhân thật là key `rl:*` của suite chạy trước đó hết hạn (cửa sổ `RATE_LIMIT_WINDOW` = 60 s) đúng vào giữa hai lần `KEYS`. Log của backend-dev cho thấy số key **giảm** (87→84, 84→82), khớp với giải thích này.
- Diff run 102 không tạo key `rl:*` có TTL ngắn hay khác thường. Các test mới chỉ đi qua limiter `federation`/`login` có sẵn với cửa sổ mặc định, không có `expire`/`PX` tự đặt trên `rl:*`. Thay đổi duy nhất có thể liên quan là thứ tự file do bộ sắp xếp của jest (theo thời lượng, file đỏ chạy trước): khi run84 chạy trong vòng 60 s sau một suite nhiều request thì xác suất cao hơn. Đây là lỗi mong manh có sẵn của test, không phải hồi quy do code. Tôi chạy federation (suite nặng nhất) ngay trước run84: 178/178 xanh.
- Kết luận: không do diff gây ra, không chặn. Nhưng vì đang làm đỏ cổng ≥ 2526 và cách sửa chỉ một dòng, **nên sửa ngay trong run này**: so theo hiệu tập thay vì so độ dài. Key hết hạn chỉ làm mất phần tử, nên cách này miễn nhiễm.
  ```ts
  const rlBefore = new Set(await rlKeys());
  ...
  expect((await rlKeys()).filter((k) => !rlBefore.has(k))).toEqual([]);
  ```
  Áp cho mọi chỗ trong file dùng `rlBefore`. Nếu không sửa thì tester chạy lại `run84-email` riêng và ghi rõ, DEBT-720 giữ mở với nguyên nhân đã đính chính.

### Pentest (D102.17)
`ROUTES` thêm `['POST','/auth/{provider}/reauth']` và một case ma trận CSRF. Vòng `for (variant of ['missing','wrong','other'])` sinh 3 id `SESS-CSRF-auth-google-reauth-*`, nên must thành 272. Con số này khớp với điều khoản dự phòng của D102.17 ("nếu harness đếm case thành id thì tester ghi con số mới"), không trái quyết định. Tester xác nhận 272/272 on/off.

## 🟡 Nên sửa
- [ ] `be/test/run84-email.int-spec.ts:88-92`: so `rl:*` theo hiệu tập (xem trên). Đã có DEBT-720; đề xuất sửa trong run này. Đồng thời đính chính mô tả DEBT-720: int chạy tuần tự, nguyên nhân là TTL hết hạn, không phải suite song song.
- [ ] **DEBT-721**, `federation.controller.ts` `page()`/`ERROR_PAGES` trong nhánh reauth: mọi lỗi của chặng reauth (`reauth_required` khi `auth_time` cũ, `reauth_failed`, `account_locked`, `invalid_state`) đều render tiêu đề "Sign-in failed" và không có link quay về `/account/*`. Riêng `reauth_required` còn hiện câu "This application requires a fresh sign-in. Please use another sign-in method.", sai ngữ cảnh: người dùng đang xác nhận lại chứ không đăng nhập, và không có phương thức nào khác. Không ảnh hưởng bảo mật vì vẫn fail-closed, nhưng gây rối khi Google trả `auth_time` cũ. Đề xuất: ở nhánh reauth, bắt `FederationError` trong service và trả `reauth_denied`-like với `returnTo` của record (đã có sẵn), hoặc truyền `actionUrl: record.returnTo` và một câu riêng "Could not confirm with Google. Try again."
- [ ] **DEBT-722 (ponytail)**: xem mục ✂️.

## 💭 Nit
- `federation.service.ts` nhánh MFA `!sameUser`: vé không mang ý định, nên sau bước 2 người dùng được 303 bình thường mà không có trang "could not be linked". Ở nhánh không MFA, trường hợp tương ứng lại hiện `not_linked`. Đúng D102.2 và vô hại (0 FI), chỉ khác UX. Nếu muốn đồng nhất thì ghi vào vé một cờ `linkRefused` thay cho ý định.
- `be/scripts/pentest/checks.mjs` case `/auth/google/reauth`: `jarA` là user có mật khẩu, nên kể cả khi CSRF bị bỏ qua, start vẫn trả `reauth_unavailable` và probe `fed_state:*` không đổi. Probe này vì vậy vô nghĩa, chỉ status 403 có sức bắt (vẫn đủ cho must). Nếu muốn probe có nghĩa thì dùng jar của một user chỉ có Google.
- `UiSessionHelper` `@Optional()`: có thể thêm một assert khởi động (hoặc một int dùng `AppModule`) rằng `providers` và `identities` đã được inject khi Google bật, để wiring hỏng không làm nút biến mất âm thầm. Hiện E2E đã che phần này.
- `reauthCallback` gọi `exchangeCode` (đi ra Google) trước khi kiểm phiên. Đúng (state đã consume), chỉ tốn một round-trip khi phiên không khớp. Có thể đảo thứ tự kiểm phiên lên trước để fail sớm.

## ✂️ Ponytail
- be/src/views/account-mfa.eta:L5: shrink: khối `if (it.google) {form "Confirm with Google"} else {noPasswordMessage + Forgot}` bị chép y hệt ở L5 và L14. Tách thành một hàm `const reauthBlock = () => ...` ở đầu template, như `confirm()` trong `sessions.eta`.
- be/src/modules/federation/federation.service.ts:L539: shrink: `reauthFailed` chỉ là `recordReauthFailed` + `throw`. Gộp thành một hàm `reauthFail(reason)` rồi ném `reauth_failed`, hoặc `account_locked` khi `reason === 'locked'`.
- be/src/modules/federation/federation-state.store.ts:L37: shrink: `reauthAfter: number` khai báo lại trong `FederationReauthState` trong khi base đã có `reauthAfter?: number`. Giữ là hợp lệ vì nó làm field thành bắt buộc, nên bỏ qua nếu muốn type chặt.

net: -12 lines possible.

## Delta lượt 2 (2026-11-27): PASS

Backend-dev sửa DEBT-720/721/722. Đã đọc diff `federation.errors.ts`, `federation.service.ts`, `federation.controller.ts`, `account-mfa.eta`, `run84-email.int-spec.ts`.

- **`FederationError.returnTo` không thể thành open redirect**: chỉ có hai nguồn, đều nằm phía server.
  - `startReauth` dùng `back = reauthReturnTo(returnTo)`, tức tập chính xác `{'/account/sessions','/account/mfa'}`.
  - Callback bọc lỗi của `reauthCallback` bằng `record.returnTo`. Giá trị này lấy từ record Redis, vốn được ghi từ cùng whitelist lúc start.
  - Query callback không bao giờ được đọc. `invalid_state` ném trước khi biết record, nên vẫn ra trang sign-in mặc định. Lỗi không phải `FederationError` (Redis/Mongo) vẫn được ném nguyên, ra 5xx qua filter (fail-closed giữ nguyên).
- **Trang "Confirmation failed" không lộ thông tin**: tiêu đề và câu chữ cố định (`REAUTH_MESSAGES`, nếu không có thì dùng `ERROR_PAGES`), `actionUrl` lấy từ whitelist. `error.eta` render qua `<%=` (có escape). Trang không chứa email, sub hay state. Trang `account_locked` (403) chỉ hiện cho chính phiên của user đó.
- **`reauthFail(reason)` gộp không đổi audit**: `AUTH_REAUTH_FAILED`, `actorType: 'system'`, `reason`, `metadata {provider, via:'federation'}`, ip/UA/requestId giống hệt bản trước. `locked` ⇒ `account_locked`, các lý do còn lại ⇒ `reauth_failed`. Các assert `failedAudits` của T2-3/11/12/13 vẫn bắt được.
- **DEBT-720**: so theo hiệu tập `rl:*` đúng như đề xuất, miễn nhiễm với key hết hạn.
- **DEBT-722**: `account-mfa.eta` còn một khối chung, hành vi không đổi (int và E2E account/mfa xanh theo log).
- **Bằng chứng (backend-dev báo)**: int FULL 2556/2556, `federation` 158 cộng `run84-email` 21 chạy liền nhau, E2E federation+account+mfa 11/11.

Không còn 🟡 mới. 💭 cũ giữ nguyên, không chặn. Tiếp: tester (pentest must kỳ vọng 272/272 on/off).
