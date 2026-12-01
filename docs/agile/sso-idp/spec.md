# Spec: Hệ thống SSO — Identity Provider (IdP)

Bản spec đầy đủ, tự chứa toàn bộ nội dung — không cần đối chiếu với bất kỳ bản nào khác.

## 1. Mục tiêu

Xây dựng một hệ thống trung gian (Identity Provider) cho phép người dùng đăng nhập một lần (Single Sign-On) và dùng chung phiên đăng nhập đó cho nhiều ứng dụng khác nhau của bạn. Hệ thống được tự triển khai từ đầu (không dùng Keycloak/Authentik/Auth0) để hiểu rõ cơ chế OAuth 2.0/OpenID Connect, thiết kế theo **OAuth 2.0 Security BCP (RFC 9700)**, **OpenID Connect Core**, và **RFC 8707 (Resource Indicators)**.

Bản thân spec không tự chứng minh hệ thống "production-ready" — điều đó còn phụ thuộc vào việc implementation đúng đặc tả, security testing, dependency audit, hạ tầng, secrets management, monitoring, incident response, và DR/backup restore. Spec này cung cấp kiến trúc, data model, luồng nghiệp vụ, và một bộ **Security Invariants** để dùng làm checklist khi implement.

## 2. Thuật ngữ

- **Client / Relying Party (RP)**: một ứng dụng cụ thể đăng ký với IdP để xin đăng nhập thay người dùng (ví dụ: `game-web`, `game-mobile`, `game-admin`). Mỗi Client có `client_id` riêng.
- **Resource / Resource Server**: một API/backend mà access token được cấp để gọi vào (ví dụ: `game-api`). **Nhiều Client có thể cùng trỏ tới một Resource** — không phải quan hệ 1-1 với "ứng dụng".
- **IdP (Identity Provider)**: chính hệ thống đang xây, đóng vai trò Authorization Server + OpenID Provider, đồng thời là Identity Broker khi liên kết Google/GitHub.

## 3. Tech stack

| Thành phần | Lựa chọn |
|---|---|
| Backend framework | NestJS |
| HTTP adapter | Fastify (`@nestjs/platform-fastify`) |
| Database bền vững | MongoDB (Mongoose) |
| Cache / dữ liệu ngắn hạn | Redis (ioredis), khuyến nghị Sentinel hoặc Cluster cho production, dùng Lua script cho các thao tác cần atomic nhiều bước |
| Quản lý khóa ký | KMS / Vault / Secrets Manager (không lưu private key thô trong MongoDB) |
| Giao thức | OAuth 2.0 Authorization Code Flow + PKCE (S256 bắt buộc), OpenID Connect (OIDC), Resource Indicators (RFC 8707) |
| Chữ ký token | JWT **RS256** — chốt một thuật toán duy nhất cho MVP để tương thích rộng giữa nhiều resource server khác nhau |

## 4. Yêu cầu chức năng đã chốt

- Đăng nhập bằng email/password, kèm email verification, password reset, account lockout, và chống account enumeration
- Đăng nhập liên kết qua Google và GitHub theo mô hình Identity Broker; chỉ hỗ trợ provider cấu hình tĩnh trong code (không cho phép cấu hình OIDC/SAML tuỳ ý qua URL người dùng nhập, để tránh SSRF)
- Consent screen bắt buộc (không auto-approve), có versioning theo scope/policy
- Multi-tenancy: chuẩn bị sẵn qua model `User`/`Tenant`/`UserTenant`, chưa cần bật ngay nhưng tenant context luôn phải lấy từ phiên đã xác thực, không bao giờ tin giá trị client gửi lên
- Resource-scoped audience theo RFC 8707: mỗi app/API là một `Resource` riêng, access token chỉ hợp lệ với đúng resource dự định; MVP dùng quy tắc 1 authorization grant = 1 resource
- Admin control-plane (quản lý client/resource) yêu cầu step-up re-authentication cho thao tác nhạy cảm
- MFA-ready: chưa bật MFA, nhưng token/session đã có chỗ cho `amr`/`acr` để không phải đổi contract khi triển khai sau này

## 5. Cấu trúc dự án

```
src/
├── main.ts                          # bootstrap, dùng FastifyAdapter
├── app.module.ts
│
├── config/                          # ConfigModule + validation schema (Joi/Zod)
│   ├── configuration.ts
│   └── validation.schema.ts
│
├── common/
│   ├── guards/                      # ClientAuthGuard, SessionGuard, AdminAuthGuard
│   ├── interceptors/                # logging, timeout
│   ├── filters/                     # exception filter chuẩn OAuth error format
│   ├── decorators/
│   └── pipes/                       # validation pipe custom
│
├── database/
│   ├── mongo/                       # Mongoose connection module
│   └── redis/                       # ioredis connection module, Lua script loader
│
├── modules/
│   ├── identity/                    # User, FederatedIdentity, Tenant, UserTenant
│   │   ├── schemas/
│   │   └── identity.service.ts
│   │
│   ├── authentication/              # login/logout, password, lockout, verification
│   │   ├── password.service.ts
│   │   ├── login.controller.ts
│   │   └── email-verification.service.ts
│   │
│   ├── federation/                  # Google/GitHub — static provider config only
│   │   ├── strategies/google.strategy.ts
│   │   ├── strategies/github.strategy.ts
│   │   └── federation.controller.ts
│   │
│   ├── sessions/                    # session Redis-backed, cookie security
│   │   └── session.service.ts
│   │
│   ├── clients/                     # Client (RP), ClientCredential (secret rotation)
│   │   ├── schemas/client.schema.ts
│   │   ├── schemas/client-credential.schema.ts
│   │   └── clients.service.ts
│   │
│   ├── resources/                   # Resource (resource server), allowedResources registry
│   │   ├── schemas/resource.schema.ts
│   │   └── resources.service.ts
│   │
│   ├── keys/                        # KMS/Vault integration, JWKS, rotation (normal + emergency)
│   │   ├── key-rotation.service.ts
│   │   └── keys.controller.ts       # GET /jwks.json
│   │
│   ├── oauth/
│   │   ├── authorization/           # /authorize — nonce carry, PKCE, resource binding, iss trong response
│   │   │   └── authorize.controller.ts
│   │   ├── token/                   # /token — atomic bind+consume code, atomic refresh rotation
│   │   │   ├── token.controller.ts
│   │   │   ├── token.service.ts
│   │   │   └── pkce.util.ts
│   │   ├── userinfo/
│   │   │   └── userinfo.controller.ts
│   │   ├── consent/
│   │   │   ├── schemas/consent.schema.ts
│   │   │   └── consent.controller.ts
│   │   └── discovery.controller.ts  # /.well-known/openid-configuration
│   │
│   ├── security/
│   │   ├── rate-limit/              # đa chiều: IP + account + device
│   │   ├── audit/                   # AuditLog chuẩn hoá + alerting
│   │   └── risk/                    # (tương lai) risk-based auth
│   │
│   └── admin/                       # quản trị client/resource, step-up re-auth
│
└── health/                          # health check cho k8s/orchestrator
```

## 6. Thiết kế kiến trúc

### 6.1 Phân chia dữ liệu MongoDB vs Redis

| Dữ liệu | Nơi lưu | Lý do |
|---|---|---|
| Client, ClientCredential, Resource, User, FederatedIdentity, Consent, Tenant, UserTenant, AuditLog | MongoDB | Bền vững, cần query/report/unique index |
| Authorization code (kèm client_id, redirect_uri, code_challenge, resource, nonce) | Redis, TTL 60s, atomic consume+bind | Ngắn hạn, dùng một lần |
| AuthorizeRequestContext (ngữ cảnh phiên `/authorize` đang xử lý dở) | Redis, TTL 5–10 phút, single-use | Giữ ngữ cảnh xuyên suốt login → consent → federation |
| Session đăng nhập | Redis, TTL theo idle/absolute timeout | Truy cập nhanh mỗi request, cần scale ngang |
| Refresh token (family, atomic rotation, tra cứu theo hash) | MongoDB, index theo `tokenHash`/`familyId` | Cần audit, revoke theo family khi phát hiện reuse |
| Password reset token / email verification token | MongoDB, `tokenHash`, atomic single-use | Cùng class bảo mật như authorization code |
| Rate limiting counter (IP + account + device) | Redis | Atomic increment tốc độ cao |
| Signing private key | KMS/Vault | Không lưu trong MongoDB, tránh lộ nếu DB bị compromise |
| Signing public key (JWKS) | Cache Redis, nguồn gốc từ KMS | Verify nhanh, không expose private key |

### 6.2 Redis HA & failure behavior

Production dùng Redis Sentinel hoặc Redis Cluster, không chạy single instance. Không được fallback session hay authorization code sang local memory khi Redis down — điều này sẽ phá khả năng scale ngang. Chấp nhận: khi Redis down, các request cần state tạm thời (login, `/authorize`) trả lỗi rõ ràng thay vì âm thầm dùng state không nhất quán.

### 6.3 Bảo mật tầng hạ tầng

- `@fastify/helmet` cho các header bảo mật cơ bản.
- Rate limiting đa chiều qua `@nestjs/throttler` + Redis storage: theo IP, theo account/email, và theo deviceId — không chỉ giới hạn theo IP vì attacker có thể xoay IP.
- **Bảng bucket và chống khoá có chủ đích (run 85, DEBT-575/016, D85.2; ASVS 6.1.1/6.3.1)**. Mọi bucket trên Redis, khoá băm (không lưu email/IP thô); Redis lỗi ở bước quyết định ⇒ fail-closed (5xx, không Argon2, không phiên).

  | Bucket | Khoá | Ngưỡng / cửa sổ | Ghi chú |
  |---|---|---|---|
  | Limiter chung `/register`, `/forgot`, `/reset` | `rl:<name>:{ip,account,deviceId}:<sha256>` | `RATE_LIMIT_MAX` / `RATE_LIMIT_WINDOW` (mặc định 100/60 s) | `deviceId` = cookie CSRF ẩn danh |
  | Limiter chung `/login` | `rl:login:{ip,deviceId}:<sha256>` | như trên | **không** có chiều `account` (là vector khoá) |
  | Login N — (email, mạng), thiết bị chưa tin cậy | `lt:{e:<sha256(email)>}:n:<sha256(mạng)>` | 5 / 900 s | mạng = IPv4 /32, IPv6 /64, IPv4-mapped ⇒ IPv4 |
  | Login A — email, mọi thiết bị chưa tin cậy | `lt:{e:<sha256(email)>}:a` | 20 / 900 s | reset thành công xoá bucket này |
  | Login D — (email, device cookie tin cậy) | `lt:{e:<sha256(email)>}:d:<sha256(cookie)>` | 10 / 900 s | không chịu N, A |
  | Đổi mật khẩu — mật khẩu hiện tại sai | `pwc:{u:<sha256(userId)>}` | 5 / 900 s (+ limiter chung `password_change` ip/account/device) | trả lại khi policy từ chối hoặc thành công |
  | Client auth `/token`, `/introspect`, `/revoke` | DEBT-029 | `CLIENT_AUTH_FAIL_*` | xem `client-auth-rate-limit.int-spec.ts` |

  - Login: N/A (hoặc D) được **reserve nguyên tử trước Argon2** (`RateLimitService.reserve`), email không tồn tại đi cùng ngưỡng và cùng phản hồi 429 cố định (`Too many sign-in attempts. Try again later or reset your password.`, `Retry-After`); audit `AUTH_LOGIN_THROTTLED` tối đa 1 lần mỗi bucket mỗi cửa sổ. Đăng nhập đúng ⇒ xoá N (hoặc D), trả lại A.
  - **Không khoá cứng theo tài khoản** (bỏ khoá tạm 15'/5 lần): login không ghi gì vào user. Khoá admin (`ADMIN_LOCKED_UNTIL`) và khoá tạm cũ còn sót trong dữ liệu vẫn được tôn trọng (khoá cũ tự hết ≤ 15').
  - Thiết bị tin cậy: cookie `idp_dc` (`__Host-idp_dc` khi Secure), 32 byte ngẫu nhiên, `HttpOnly; SameSite=Lax; Path=/; Max-Age=7776000`, không `Domain`; đặt sau đăng nhập mật khẩu thành công với giá trị **mới mỗi lần** (D85.11: không dùng lại cookie gửi lên, hash cũ bị `ZREM`; federation không đọc/đặt). Có cookie đúng dạng thì luôn tra ZSET, kể cả email không tồn tại (DEBT-597, cùng số round-trip). Tin cậy gắn **với user**: ZSET `dc:{u:<sha256(userId)>}` (member = sha256(cookie), score = lần đăng nhập thành công gần nhất, giữ 20 thiết bị, 90 ngày). Ghi trust lỗi ⇒ chỉ mất trạng thái tin cậy (fail-safe). `revokeAllUserCredentials` (reset, đổi mật khẩu, khoá admin, admin revoke sessions, logout toàn cục) xoá ZSET (best-effort, không đổi kết quả).
  - **Giới hạn còn lại**: kẻ chung NAT hoặc chung mạng /64 với nạn nhân chặn được nạn nhân **trên thiết bị mới** tối đa 15' mỗi lần (bucket N), và kẻ có botnet giữ bucket A bão hoà thì chặn được nạn nhân trên thiết bị mới; nạn nhân thoát bằng thiết bị quen (D không chịu N/A) hoặc đặt lại mật khẩu (xoá A). Đoán mật khẩu tối đa 5 lần/mạng và 20 lần/email mỗi 15' trên thiết bị chưa tin cậy; kẻ từng giữ device cookie hợp lệ (đã biết mật khẩu) được 10 lần/15' cho tới khi reset/đổi mật khẩu.
- `class-validator` + `class-transformer` cho mọi input, bật `whitelist: true` để chặn field lạ.
- Logging bằng Pino (mặc định của Fastify), redact tuyệt đối các field nhạy cảm: password, access_token, refresh_token, authorization_code, client_secret không bao giờ xuất hiện trong log.
- HTTPS bắt buộc ở production (redirect HTTP→HTTPS ở tầng gateway).

### 6.4 Quản lý khóa ký (Key Management)

Private signing key nằm trong KMS/Vault, ứng dụng chỉ decrypt vào memory khi cần ký, không bao giờ expose qua API. Mỗi key có `kid` riêng.

**Rotation thông thường**: phát hành key mới làm active key; JWKS vẫn giữ công bố key cũ (chỉ để verify, không dùng để ký mới) cho tới khi mọi token đã ký bằng key cũ hết hạn tự nhiên, sau đó mới gỡ khỏi JWKS.

**Rotation khẩn cấp** (khi nghi ngờ key bị lộ): publish key mới ngay lập tức, đồng thời **gỡ key cũ khỏi JWKS ngay** thay vì đợi token hết hạn tự nhiên — chấp nhận việc các access token đang lưu hành ký bằng key cũ sẽ fail verify sớm hơn dự kiến, đây là đánh đổi chủ động khi có compromise.

### 6.5 Khả năng mở rộng ngang

State (session, authorization code, rate limit counter) nằm ở Redis, không lưu local memory của từng instance → nhiều instance NestJS có thể chạy song song sau load balancer mà không cần sticky session.

## 7. Resource Indicators (RFC 8707)

Vì mục tiêu ban đầu là nhiều app dùng chung một IdP, access token phải chỉ hợp lệ với đúng resource server dự định — không dùng chung một `aud` cho tất cả app. Sáu quy tắc bắt buộc:

1. **`resource` phải là absolute URI, không có fragment.** Ví dụ hợp lệ: `https://api.game.example.com/`. Không chấp nhận `game-a` hay dạng định danh ngắn.
2. **Client không được tự khai `resource` tuỳ ý.** Mỗi `Client` có một danh sách `allowedResources[]` đã đăng ký sẵn; khi client xin một `resource` không nằm trong danh sách này, IdP reject ngay ở `/authorize`.
3. **MVP: một authorization grant chỉ bind với đúng một resource.** `AuthorizeRequestContext` và `AuthorizationCode` phải lưu `resource` đã chọn ngay từ bước `/authorize`; `/token` không được phép đổi sang resource khác với resource đã bind trong code.
4. **`RefreshToken` phải bind với `scope` và `resource` gốc của grant; refresh không bao giờ mở rộng scope** (DEBT-512, run 75). `resource` giữ nguyên. Scope phát ra = scope family ∩ `Client.scopes` ∩ (OIDC ∪ `Resource.scopes`) **hiện hành**, tính trước khi ký, và được lưu vào RT kế nhiệm (admin thêm lại scope sau đó KHÔNG làm quyền sống lại; muốn lấy lại phải `/authorize` mới). `scope=` trong body chỉ thu hẹp thêm access token (RFC 6749 §6), không đổi scope family; scope ngoài family hoặc giao rỗng với phần còn lại ⇒ `invalid_scope` (family vẫn sống). Family bị `invalid_grant` + revoke (audit `TOKEN_REFRESHED failure scope_not_allowed`) khi: (i) giao rỗng; (ii) family có scope ngoài OIDC nhưng không còn scope ngoài OIDC nào; (iii) `offline_access` bị gỡ khỏi `Client.scopes`. Family chỉ có scope OIDC (resource `scopes: []`) không bị (ii). AT đã phát giữ nguyên scope tới khi hết hạn (≤ 15'); race admin thu hẹp giữa pre-check và rotate được chấp nhận trong cùng giới hạn đó — lần refresh kế tiếp thu hẹp lại. Consent không đổi khi thu hẹp.
5. **`Resource.scopes` được thực thi** (DEBT-321, run 75). Scope cấp được = `Client.scopes` ∩ (OIDC ∪ `Resource.scopes`); scope OIDC chuẩn (`openid profile email offline_access`) chỉ so với `Client.scopes`. Áp ở `/authorize` (kể cả resume sau login; scope ngoài giao ⇒ `invalid_scope` redirect, không tạo context/code), chặn trên khi ghi consent, và khi đổi code ở `/token` (scope của code ngoài giao hiện hành ⇒ `invalid_grant`, audit `scope_not_allowed`). Yêu cầu mới thì từ chối, grant sống lâu (refresh) thì thu hẹp. Discovery `scopes_supported` không đổi. Guard: `PATCH /admin/resources/:id` của resource `admin` (`identifier = <issuer>/admin/`) phải giữ cả `admin.read` và `admin.write`, nếu không ⇒ 400 `invalid_request`, DB không đổi (chống tự khoá fe-admin).
6. **Chống tự khoá client console** (DEBT-515, run 76). Client console = client đã phát hành admin token của request (`client_id` của token; không có cấu hình riêng). `PATCH /admin/clients/:clientId` lên chính client đó không được: (a) disable (409, có từ B6.3a); (b) bỏ bất kỳ scope nào có trong `scope` của token (kể cả `openid`, `offline_access`); (c) bỏ resource `admin` khỏi `allowedResources`; (d) bỏ `authorization_code` khỏi `grantTypes`, hoặc bỏ `refresh_token` khi token có `offline_access`. Vi phạm ⇒ 409 `conflict` với thông điệp cố định (không chứa giá trị input/token), kiểm theo thứ tự (b)→(c)→(d), trước mọi ghi và trước kiểm quyền tenant_admin ⇒ DB không đổi, không audit. Quy tắc chỉ dựa vào body, token và id bất biến của resource `admin` nên hai PATCH đồng thời luôn để lại trạng thái hợp lệ. Sửa client console từ một client admin-capable khác thì được (không phải tự khoá, còn đường khôi phục). Chưa chặn: xoá redirect URI / post-logout URI, `DELETE` đúng secret version console đang dùng (DEBT-517; khôi phục theo runbook-ops §7).

```
Resource {
  resourceId
  identifier       # absolute URI, ví dụ https://api.game-a.example.com/
  scopes[]         # ví dụ: game_a.read, game_a.write
}

Client {
  ...
  allowedResources[]   # danh sách resourceId được phép xin
}
```

## 8. Token contract

**ID Token** — dành cho Client/RP, không dùng để gọi API, `aud` = `client_id`:
```json
{
  "iss": "https://id.example.com",
  "sub": "usr_01J...",
  "aud": "client_web_123",
  "exp": 1790000000,
  "iat": 1789999100,
  "auth_time": 1789998990,
  "nonce": "xyz",
  "amr": ["pwd"],
  "acr": "urn:idp:aal1"
}
```

**Access Token** — dành cho Resource Server, `aud` = định danh của resource:
```json
{
  "iss": "https://id.example.com",
  "sub": "usr_01J...",
  "aud": "https://api.game.example.com/",
  "exp": 1790000900,
  "iat": 1790000000,
  "jti": "tok_xxx",
  "scope": "game.read",
  "client_id": "client_web_123",
  "sid": "<sha256 hex 64 ký tự của session id>"
}
```

**Quy tắc bắt buộc:**
- `sub` là internal identifier bất biến, không dùng email làm `sub`.
- Resource server bắt buộc validate `iss`, `aud`, `exp`, và chữ ký trước khi tin bất kỳ claim nào khác.
- Access token sống ngắn hạn (khuyến nghị 15 phút).
- `sid` (khi có) = `sessionRef` = sha256(session id) của phiên IdP đã phát hành grant; AT mint từ refresh mang `sid` của family. `sid` là định danh, không phải credential — không endpoint nào hành động theo `sid` do client gửi mà không kiểm ownership qua phiên đã xác thực.

**Quyết định về revocation strategy** (chốt rõ ràng, không để mở): MVP dùng self-contained JWT access token, ngắn hạn (15 phút), không denylist `jti` (ngoại lệ từ run 91: `at_revoked:{jti}` khi authorization code bị dùng lại, D91.8). Logout hoặc revoke tác động ngay tới session và refresh-token family. Với access token, **resource server tự verify JWT offline vẫn chấp nhận token tới `exp`** (độ trễ tối đa = TTL access token); resource server cần tín hiệu tức thời phải gọi `/introspect`.
`/introspect` (access token) và `/userinfo` trả inactive / `401 invalid_token` khi: chữ ký/`iss`/`exp`/`typ` sai; client phát hành không còn hoặc không còn được cấp `aud`; user `sub` không còn; **hoặc phiên `sid` đã bị chấm dứt chủ động** (local/global logout, thu hồi thiết bị, đổi/reset mật khẩu) — hiệu lực ngay, qua tombstone `sess_end:{sid}` sống `TTL access token + 60s`. Caller `/introspect` không phải client của token và không giữ `aud` nhận `{active:false}` **trước** mọi tra cứu phụ thuộc nội dung token.
Giới hạn có chủ đích: (1) phiên **hết hạn tự nhiên** (idle/absolute) hoặc **bị thay khi đăng nhập lại** (re-login, `prompt=login`, `max_age`) KHÔNG ghi tombstone, KHÔNG revoke refresh family và KHÔNG làm access token inactive — refresh token `offline_access` sống độc lập với phiên trình duyệt; family đó chỉ bị thu hồi bởi logout toàn cục, reset mật khẩu, `/revoke` hoặc reuse detection; (2) access token không có `sid` (family phát hành trước B4.7) chỉ theo quy tắc client/aud/user; (3) mất dữ liệu Redis ⇒ quay về baseline ≤ TTL access token. Lỗi Redis/DB khi kiểm ⇒ 500, không bao giờ `active:true`/200.
Hướng dẫn cho RP/RS (khi nào gọi `/introspect`, danh sách sự kiện thu hồi gồm denylist `at_revoked:{jti}` khi code bị dùng lại từ run 91, verify cục bộ, JWKS, ID token): [`docs/integration-rp-rs.md`](../../integration-rp-rs.md).

## 9. Các luồng chính

### 9.1 `state`, `nonce`, `request_id` — ba khái niệm khác nhau, không được lẫn lộn

- **`state`**: do **Client (RP) sinh ra**, gửi trong request `/authorize` để RP tự chống CSRF phía họ. IdP chỉ có trách nhiệm **giữ nguyên và echo lại y hệt** trong redirect về `redirect_uri` — IdP không tạo, không sửa, không dùng `state` của RP làm khoá tra cứu nội bộ.
- **`nonce`**: do RP sinh ra, gửi trong request `/authorize`, dùng để bind authentication request với ID Token. **IdP chỉ có trách nhiệm mang giá trị này vào ID Token không đổi.** Việc validate `nonce` trong ID Token nhận được có khớp với giá trị đã gửi ban đầu hay không là **trách nhiệm của RP**, thực hiện khi RP nhận và kiểm tra ID Token — không phải IdP tự validate nonce của chính token nó vừa tạo.
- **`request_id`** (nội bộ IdP): định danh dùng để lưu và khôi phục ngữ cảnh của một phiên `/authorize` đang xử lý dở (login → consent → có thể phải qua federation Google/GitHub) — hoàn toàn không liên quan đến `state`/`nonce` của RP. Khi cần đi qua Google/GitHub, IdP tự sinh **một `state` riêng của chính nó** cho leg đó (khác với state của RP) và gắn `request_id` vào đó để nối lại ngữ cảnh sau khi Google/GitHub callback về.

**AuthorizeRequestContext** (Redis, TTL 5–10 phút, single-use, xoá ngay sau khi resume):
```
authz_ctx:{request_id}
{
  clientId, redirectUri, codeChallenge, scope, resource,
  originalState,     # state của RP — chỉ giữ để echo lại đúng lúc redirect cuối cùng
  nonce,
  createdAt, expiresAt
}
```

**Gắn trình duyệt (DEBT-413, run 81)**: khi outcome là `login_required`, IdP set cookie `idp_authz` (`__Host-idp_authz` khi Secure; `HttpOnly; SameSite=Lax; Path=/; Max-Age=600`, giá trị CSPRNG, dùng lại nếu đã có — không xoay, nhiều tab dùng chung) và context `login` lưu `bindingHash = sha256(cookie)` (không lưu giá trị thô; không bao giờ vào view/URL/log/audit).
Resume `/authorize?request_id=` chỉ tiêu thụ context `login` khi cookie của request khớp `bindingHash` — so trong Lua **trước** DEL, nên người có URL mà không có cookie (hoặc context cũ không có `bindingHash`) nhận trang "Request expired" 400 và không "đốt" được context của nạn nhân. Context `consent` không đổi (gắn `sessionRef`, DEBT-123).

### 9.2 Authorization Code Flow + PKCE + Resource binding

```
/authorize?
  response_type=code
  client_id=xxx
  redirect_uri=xxx
  resource=https://api.game.example.com/
  scope=game.read
  state=xxx
  nonce=xxx
  code_challenge=xxx
  code_challenge_method=S256
```

1. Validate toàn bộ tham số: `redirect_uri` phải khớp chính xác tuyệt đối với URI đã đăng ký (không trailing slash khác, không query lạ, không wildcard); `code_challenge_method` phải là `S256` — reject nếu client gửi `plain`; `resource` phải nằm trong `allowedResources[]` của client.
2. Tạo `AuthorizeRequestContext` (9.1). Nếu chưa có session hợp lệ, redirect sang trang đăng nhập.
3. Sau khi đăng nhập (email/password hoặc qua Google/GitHub — xem 9.9) và qua bước consent (9.4), sinh `AuthorizationCode`, lưu vào Redis kèm toàn bộ ngữ cảnh (client_id, redirect_uri, code_challenge, resource, scope, nonce, user_id), TTL 60 giây, single-use, atomic (xem 9.5).
4. Redirect về `redirect_uri` kèm `code`, `state` gốc của RP (echo nguyên vẹn), và **`iss=https://id.example.com`** (theo RFC 9207 — giúp RP phát hiện mix-up attack khi RP tích hợp với nhiều authorization server khác nhau; chi phí thêm gần như bằng 0 nên luôn nên có).
5. Client gọi `/token` (server-to-server), xác thực theo `token_endpoint_auth_method` của client (9.3), atomic consume code kèm binding validation (9.5), đổi code lấy `access_token` (aud = resource đã bind), `id_token` (chứa nonce khớp request gốc), và `refresh_token`.

### 9.3 Client authentication & secret rotation

```
Client {
  clientType: "public" | "confidential"
  token_endpoint_auth_method: "none" | "client_secret_basic" | "client_secret_post"
  redirectUris[]              # exact match, không wildcard
  allowedCorsOrigins[]        # tách riêng khỏi redirectUris — xem 9.7
  allowedResources[]          # xem mục 7
}

ClientCredential {            # hỗ trợ secret rotation có overlap
  id, clientId, secretHash, version
  createdAt, expiresAt, revokedAt
}
```

- **Confidential client** (backend web app): có `client_secret`, dùng `client_secret_basic`.
- **Public client** (SPA/mobile/desktop): không có secret thật sự bảo mật được → `token_endpoint_auth_method = none`, bắt buộc PKCE S256.
- **Rotation secret có overlap**: khi rotate, phát hành `ClientCredential` mới với `version` tăng, giữ credential cũ còn hiệu lực trong một khoảng grace period đã định trước (ví dụ vài ngày) để không phải ép mọi backend client đổi secret cùng một lúc, sau đó mới revoke bản cũ.

### 9.4 Consent Screen

```
Consent {
  userId, clientId
  grantedScopes[]
  policyVersion, termsVersion
  grantedAt, updatedAt, revokedAt
}
```

- Sau khi có session hợp lệ, kiểm tra đã tồn tại `Consent` khớp `clientId` + đã bao phủ đủ `scope` đang xin (và đúng `policyVersion`/`termsVersion` hiện hành) chưa. Nếu có → bỏ qua màn hình, cấp code luôn. Nếu chưa → hiển thị trang consent liệt kê các quyền app đang xin.
- User bấm "Cho phép" → lưu `Consent` → tiếp tục cấp code. Bấm "Từ chối" → redirect về `redirect_uri` kèm `error=access_denied`.
- Hỗ trợ tham số `prompt`: `prompt=none` (nếu chưa login/consent, trả lỗi `login_required`/`consent_required` thay vì tự ý redirect UI), `prompt=login` (ép đăng nhập lại), `prompt=consent` (ép hiển thị lại màn hình consent dù đã từng đồng ý).
- **Câu hỏi cần chốt trước khi code**: với multi-tenancy và multi-resource, `Consent` nên scope theo `user × client` (đơn giản) hay `user × tenant × client × resource` (chi tiết hơn, đúng hơn về mặt boundary nhưng phức tạp hơn khi triển khai)? Cần quyết định trước khi viết migration schema chính thức.

### 9.5 Atomicity bắt buộc — chống race condition

Đây là nhóm yêu cầu dễ bị bỏ sót nhất khi tự viết IdP: kiểm tra rồi mới cập nhật ("check-then-act") luôn có race window dưới traffic đồng thời.

**Authorization code — atomic consume kèm binding validation.** Không được xoá code trước rồi mới validate `client_id`/`redirect_uri` sau — vì một request `/token` với thông tin sai (client_id sai, redirect_uri sai, code_verifier sai) vẫn có thể vô tình "tiêu" mất code hợp lệ trước khi request thật sự hợp lệ kịp dùng (authorization-code premature consumption / DoS). Toàn bộ điều kiện định danh phải nằm trong cùng một atomic step, ví dụ bằng Redis Lua script:

```lua
-- consume-with-binding: chỉ xoá nếu client_id và redirect_uri khớp đúng
local value = redis.call('GET', KEYS[1])
if not value then return nil end
local data = cjson.decode(value)
if data.clientId ~= ARGV[1] or data.redirectUri ~= ARGV[2] then
  return nil                       -- KHÔNG xoá — sai định danh, để request hợp lệ khác vẫn dùng được
end
redis.call('DEL', KEYS[1])
return cjson.encode(data)          -- trả về code_challenge, resource, nonce... để verify tiếp
```
Sau khi có `data` trả về, mới verify `code_verifier` (PKCE), xác thực client, rồi phát hành token với đúng `resource` đã bind trong code.

**Refresh token — atomic rotation, tra cứu bằng hash** (client giữ giá trị bí mật ngẫu nhiên, DB chỉ lưu `SHA-256(refreshTokenValue)`, không bao giờ lưu plaintext, và không tra cứu bằng `_id` có thể đoán được):
```
tokenHash = SHA256(refreshTokenValue)
result = RefreshToken.findOneAndUpdate(
  { tokenHash, revokedAt: null },
  { $set: { revokedAt: now, replacedBy: newTokenHash } }
)
// result === null → token đã bị dùng/revoke trước đó → reuse detected → revoke toàn bộ family, buộc đăng nhập lại
// result !== null → rotation thành công, duy nhất
```
Refresh token mới phát hành phải giữ nguyên `scope`/`resource` của token gốc trong family.

**Email verification / password reset token** — cùng một class race condition, xử lý atomic tương tự:
```
findOneAndUpdate(
  { tokenHash, usedAt: null, expiresAt: { $gt: now } },
  { $set: { usedAt: now } }
)
```

**Quyết định UX cho refresh-token race** (ví dụ: client gửi request refresh, gặp network timeout, không biết đã thành công hay chưa, gửi lại request cũ với refresh token đã dùng): MVP chọn **strict rotation** — reuse bị phát hiện sẽ revoke toàn bộ family ngay lập tức, không có cơ chế grace-period cho phép dùng lại. Đây là lựa chọn an toàn hơn, đánh đổi bằng việc client thỉnh thoảng phải xử lý đăng nhập lại trong trường hợp hiếm gặp — cần ghi rõ trong test matrix để không bị hiểu nhầm là bug khi test.

### 9.6 Session security & cookie topology

- Cookie: `Set-Cookie: __Host-idp_session=<opaque random>; HttpOnly; Secure; SameSite=Lax; Path=/` (không bao giờ `Domain`) — không dùng JWT làm session cookie, không chứa userId/email dạng plaintext trong giá trị cookie. Prefix `__Host-` (DEBT-008, run 73) áp khi `SESSION_COOKIE_SECURE=true` (bắt buộc production); dev/E2E http (`false`) dùng tên `idp_session` không `Secure`. Identity CSRF form login theo cùng quy tắc: `__Host-idp_csrf`. Cắt cứng: khi `Secure`, tên cũ bị bỏ qua (không fallback) ⇒ mọi người dùng đăng nhập lại 1 lần sau deploy (runbook-deploy §11).
- **Session fixation protection**: cấp session ID hoàn toàn mới ngay sau khi đăng nhập thành công, không tái sử dụng session ID đã có từ trước khi login (kể cả session ID của trạng thái anonymous).
- Idle timeout (ví dụ 8 giờ) và absolute timeout (ví dụ 30 ngày) — điều chỉnh theo yêu cầu sản phẩm thực tế.
- **`SameSite` không đồng nghĩa với "same-origin".** Vì IdP dùng chung cho nhiều domain con khác nhau (`app-a.example.com`, `game-b.example.com` → `id.example.com`), và trình duyệt hiện đại (Safari ITP, Chrome dần hạn chế third-party cookie) khiến silent SSO qua iframe (`prompt=none`) không đáng tin cậy trên mọi trình duyệt, cần lập **cookie topology test matrix** trước khi launch, bao gồm: interactive login (top-level redirect — phải hoạt động ổn định trên mọi domain topology), `prompt=none` qua iframe (test riêng, coi là "best-effort" chứ không phải cơ chế chính), logout, request qua fetch/XHR, và test trên cả Safari/Firefox/Chrome vì hành vi cookie khác nhau đáng kể giữa các trình duyệt. Khuyến nghị ưu tiên top-level redirect flow làm cơ chế chính, không thiết kế phụ thuộc vào iframe silent-auth.

#### Ma trận X3 — kết quả đo (run 73, 2026-11-07)

Suite `e2e/x3/cookie-matrix.spec.ts` (`pnpm -C e2e e2e:x3`, chạy 2 lần, kết quả trùng nhau, 39/39 xanh). Topology `*.localhost` sau TLS proxy loopback: IdP `idp.alpha.localhost`; RP **same-site** `app.alpha.localhost`; RP **cross-site** `app.beta.localhost` (PSL coi `localhost` như TLD). Trình duyệt Playwright 1.64.0: Chromium 156.0.8078.4, Firefox 157.0, WebKit 27.2 (Windows). Ô ghi kết quả và việc `__Host-idp_session` có được gửi tới IdP hay không (đo tên cookie, không đo giá trị). Nguồn: `docs/agile/sso-idp/runs/73-X3/x3-matrix.json` (ca 8: `runs/74-sweep-be1/x3-matrix.json`, run 74 42/42) (bản chạy 2026-11-07; tạo lại bằng `pnpm -C e2e e2e:x3` → `e2e/test-results/x3-matrix.json`, thư mục này bị xoá ở lượt E2E kế tiếp).

| Ca | Topology | Chromium 156 | Firefox 157 | WebKit 27.2 (Windows) |
| --- | --- | --- | --- | --- |
| 1 Đăng nhập tương tác (top-level → form → consent → callback) | same-site | ✅ đăng nhập; cookie lưu `Secure; HttpOnly; Lax; Path=/`, host-only | ✅ như Chromium | ✅ đăng nhập; cookie lưu `SameSite=None` (không áp SameSite) |
| | cross-site | ✅ như same-site | ✅ | ✅ (lưu `None`) |
| 2 SSO trên RP thứ hai (GET top-level `/authorize`) | same-site | ✅ không hiện form, session gửi | ✅ session gửi | ✅ session gửi |
| | cross-site | ✅ không hiện form, session gửi (Lax theo top-level GET) | ✅ session gửi | ✅ session gửi |
| 3 Logout RP-initiated + replay cookie cũ | same-site | ✅ cookie xoá, `/authorize` ⇒ form; replay ⇒ ẩn danh | ✅ | ✅ |
| | cross-site | ✅ | ✅ | ✅ |
| 4 POST từ trang RP tới `/logout` không `_csrf` | same-site | 403, session gửi, session sống | 403, session gửi, sống | 403, session gửi, sống |
| | cross-site | 403, **session không gửi**, sống | 403, **không gửi**, sống | 403, session **gửi** (không áp SameSite), sống |
| 5 fetch: Bearer `/userinfo` + `/demo/me` qua CORS; fetch `credentials:'include'` | same-site | 200/200; credentialed: session gửi | 200/200; gửi | 200/200; gửi |
| | cross-site | 200/200; credentialed: **không gửi** | 200/200; **không gửi** | 200/200; **gửi** |
| 6 Cookie tossing từ `app.alpha` (`document.cookie`, `Domain=alpha.localhost`) | sibling same-site | ✅ `__Host-…; Domain` bị từ chối; `idp_session=<sid user khác>` đến IdP nhưng bị bỏ qua (danh tính không đổi; context ẩn danh vẫn ra form) | ✅ | ✅ |
| 7 `prompt=none` trong iframe (best-effort, chỉ ghi nhận) | same-site | `code` | `code` | `code` |
| | cross-site | `login_required` | `login_required` | `code` |
| 8 Tossing `idp_fed` từ `app.alpha` rồi đăng nhập Google (mock) (run 74, DEBT-505) | sibling same-site | ✅ `__Host-idp_fed; Domain` bị từ chối; `idp_fed` tossed (`Path=/auth/`) đến callback nhưng bị bỏ qua; đăng nhập xong, `__Host-idp_fed` host-only, giá trị ≠ tossed | ✅ | ✅ |

- **WebKit Windows ≠ Safari** (DEBT-506): bản WebKit Playwright trên Windows không áp `SameSite` (lưu là `None`, gửi ở POST/fetch/iframe cross-site), nên cột WebKit không thay được kiểm trên Safari thật. Kết quả iframe đo trên profile không chặn cookie bên thứ ba, nên lạc quan (DEBT-507). Cookie federation có `__Host-` khi `Secure` (DEBT-505, run 74): `__Host-idp_fed` (binding chống login-CSRF) và `__Host-idp_link` (link đang chờ), `Path=/`, không `Domain`, cắt cứng như phiên (không đọc tên cũ `idp_fed`/`idp_link`).
- **Quyết định `SameSite`: giữ `Lax`** (không thêm env cấu hình `SameSite`). Lý do theo số đo: (a) `Lax` vẫn cho SSO top-level cross-site (ca 2), là cơ chế chính; `Strict` sẽ làm hỏng ca này vì GET top-level cross-site không mang cookie `Strict` (probe tech-lead run 73). (b) `Lax` chặn cookie ở POST và fetch cross-site trên Chromium/Firefox (ca 4, 5), là một lớp phòng CSRF ngoài `_csrf`. `None` bỏ mất lớp đó và vẫn không cứu được silent SSO qua iframe trên Safari ITP/Firefox TCP. (c) Silent SSO qua iframe cross-site đã `login_required` trên Chromium/Firefox với `Lax` ⇒ RP phải dùng top-level redirect, đúng khuyến nghị ở trên.

### 9.7 CORS tách khỏi `redirect_uris`

`redirect_uris` chỉ dùng để validate OAuth redirect (điều hướng top-level của trình duyệt), **không** được dùng làm allowlist CORS cho các API mà JavaScript trên trình duyệt gọi trực tiếp (ví dụ `/userinfo` gọi bằng `fetch`). Dùng field riêng `allowedCorsOrigins[]` trên `Client`, chỉ áp dụng CORS cho những endpoint thực sự cần gọi từ browser.

### 9.8 Logout — tách "session logout" khỏi "token revocation", và CSRF boundary

```
Local logout (mặc định, POST /logout):
  - huỷ session hiện tại của thiết bị/trình duyệt đang gọi
  - revoke refresh-token family đang active gắn với phiên này

Global logout (POST /logout?scope=all):
  - huỷ toàn bộ session của user trên mọi thiết bị
  - revoke toàn bộ refresh-token family của user
  - kích hoạt RP logout (front-channel ngay, back-channel nếu có triển khai)
```

- `GET /logout`: chỉ hiển thị màn hình xác nhận hoặc bắt đầu luồng RP-initiated logout theo chuẩn OIDC, **không** tự huỷ session ngay lập tức — tránh trường hợp CSRF-triggered logout thông qua một thẻ `<img>` hay link ẩn trỏ tới `/logout`.
- `POST /logout` (được bảo vệ bằng CSRF token hoặc same-site cookie enforcement): mới thực sự thực hiện hành động huỷ — đây là destructive action.
- 4 lớp logout đầy đủ: (1) local session logout tại IdP, (2) RP-initiated logout (`/logout` nhận `id_token_hint`, redirect về client sau khi huỷ session), (3) front-channel logout (thông báo các RP khác qua iframe), (4) back-channel logout (server-to-server notify RP để RP tự huỷ session cục bộ — có thể triển khai sau, xếp P1).
- Mọi đường **chấm dứt phiên chủ động** (local/global logout, thu hồi thiết bị, reset mật khẩu) ghi tombstone `sess_end:{ref}` cùng thao tác xoá `sess:{ref}` ⇒ access token mang `sid` đó inactive ngay tại `/introspect`/`/userinfo`. Thứ tự bắt buộc: revoke refresh family → xoá phiên + tombstone → revoke refresh family lần 2 (sweep, idempotent) — để family được `/token` tạo song song không sống sót (§15 inv. 29). Lỗi hạ tầng ở bất kỳ bước nào ⇒ thao tác báo thất bại (5xx), không báo thành công; reset mật khẩu không rollback mật khẩu mới.
- Phiên **hết hạn tự nhiên** (idle/absolute) và phiên cũ **bị thay khi đăng nhập lại** (session fixation, §9.6) chỉ bị xoá, KHÔNG tombstone, KHÔNG revoke family (§8 giới hạn 1).
- Reset mật khẩu thu hồi toàn bộ session **và** toàn bộ refresh family của user.
- Front-channel hiện chỉ gửi `iss` (chưa `sid`, DEBT-044).

### 9.9 Identity Broker (Google/GitHub) & account linking an toàn

Auth Server không tự xác thực Google/GitHub thay app con, mà đóng vai trò **broker**: nhận kết quả xác thực từ Google/GitHub rồi tự phát hành token chuẩn hoá (JWT riêng) cho các app con — app con không cần biết user đăng nhập bằng phương thức nào.

1. Trang login hiển thị: form email/password hoặc nút "Đăng nhập với Google/GitHub".
2. Trước khi redirect ra ngoài, IdP đã có `AuthorizeRequestContext` (9.1) lưu ngữ cảnh gốc. Khi chọn Google/GitHub, IdP tự sinh **`state` riêng của chính nó** cho leg này, gắn `request_id` vào đó, rồi redirect sang Google/GitHub.
3. Google/GitHub callback về `/auth/google/callback` (hoặc `/auth/github/callback`) → IdP dùng `request_id` lấy lại `AuthorizeRequestContext` gốc.
4. Tìm hoặc tạo `User` local, liên kết qua bản ghi `FederatedIdentity { userId, provider, providerId, email, emailVerified, createdAt, lastLoginAt }` — collection riêng, không nhúng mảng trong `User` để tiện đặt unique index.
5. **Không tự động link chỉ vì email trùng.** Nếu email trả về từ Google/GitHub trùng với một tài khoản local đã tồn tại, yêu cầu user đăng nhập lại bằng tài khoản local đó để xác nhận quyền sở hữu, rồi mới ghi nhận liên kết vào `FederatedIdentity` — tránh account takeover khi email chưa chắc đã được xác minh đúng chủ.
6. Tiếp tục luồng như đăng nhập thường: qua bước consent (9.4) rồi cấp `authorization code`.

**Ràng buộc SSRF cho MVP**: chỉ hỗ trợ Google/GitHub với endpoint cấu hình cứng trong code, không có tính năng "thêm OIDC/SAML provider tuỳ ý qua URL do người dùng hoặc tenant nhập" — tránh SSRF vào metadata endpoint nội bộ (`169.254.169.254`, `localhost`, các service nội bộ khác). Nếu tương lai cần hỗ trợ custom provider theo yêu cầu tenant, phải thiết kế allowlist domain nghiêm ngặt riêng cho tính năng đó, không mở tự do.

**Liên kết khi tài khoản đã bật MFA (run 102, D102.2–D102.5)**: ở bước 5, mật khẩu đúng của tài khoản đã bật MFA **không** liên kết ngay; ý định liên kết (`userId`, provider, `providerId`, email — chỉ lấy từ pending link đã consume, không bao giờ từ form) đi trong vé MFA (`mfa_pend:*`, 300 s, single-use). `FederatedIdentity` chỉ được ghi trong `MfaLoginService.complete` sau khi mã TOTP **hoặc** mã khôi phục đúng, `DEL` vé thắng, `establish` và re-check (khoá, `pwdFp`, `enrolledAt`) đã qua. Người đăng nhập khác user của pending link ⇒ vé không mang ý định. Danh tính đã gắn user khác ⇒ vẫn đăng nhập, trang "could not be linked", không `ACCOUNT_LINKED`; lỗi ghi khác ⇒ huỷ phiên mới, 5xx. Vé hết hạn/hết lượt/dùng lại ⇒ ý định mất (phải chạy lại provider). Audit `ACCOUNT_LINKED {provider, mfa: totp|recovery}` sau `AUTH_LOGIN_SUCCESS`/`SESSION_CREATED`.

**Thư báo gắn danh tính (run 104, D104.1–D104.5, DEBT-719)**: ngay sau khi `FederatedIdentity` được ghi vào tài khoản **đã có** (nhánh không MFA và nhánh vé MFA), gửi fire-and-forget 1 thư "A new sign-in method was added to your account" tới email **hiện tại trong DB** của user: tên provider (Google/GitHub), thời điểm UTC, link `/account/sessions` và hướng dẫn nếu không phải bạn (đặt lại mật khẩu, đăng xuất phiên khác, liên hệ quản trị viên để gỡ). Không có email, `providerId`, IP, UA, token. Không gửi khi provision user mới hoặc không liên kết (sai mật khẩu/binding, khác user, trùng, lỗi, replay). Lỗi gửi không đổi kết quả liên kết, đếm `auth_mail`, log cố định không PII.

**Xác thực lại bằng Google cho `/account/*` (run 102, D102.7–D102.12, DEBT-622)**: tài khoản **không mật khẩu** có danh tính Google, phiên ngoài cửa sổ 5' (D88.18), thấy nút "Confirm with Google" (`POST /auth/google/reauth`, CSRF gắn cookie phiên; CSP `form-action` của trang thêm origin `authorizeUrl` Google chỉ khi form hiện). State cùng store `fed_state:*` (10', single-use, PKCE S256, nonce, binding `idp_fed`) có `kind: reauth`, `sessionRef`, `userId`, `returnTo` ∈ {`/account/sessions`, `/account/mfa`} (so sánh chính xác, khác ⇒ `/account/sessions`); Google nhận `max_age=0`, callback chung (`/auth/google/callback`) đòi `auth_time` ≥ lúc bắt đầu − 60 s. Callback nhánh reauth không bao giờ đăng nhập/tạo user/liên kết: cần đúng phiên đã bắt đầu (sha256 cookie = `sessionRef`, còn sống, cùng user), `(google, sub)` đã gắn đúng user đó, user không khoá; đạt ⇒ dấu `sess_reauth:{ref}` 300 s rồi 302 về `returnTo`. Dấu **không** đổi `authTime`/`amr`/`mfaAt` của phiên: chỉ re-auth `/account/*` đọc nó (`max_age` của RP, cổng admin không thấy). Có mật khẩu ⇒ dùng mật khẩu; GitHub không ép đăng nhập lại được ⇒ từ chối (tài khoản chỉ GitHub: phiên < 5' hoặc đặt mật khẩu qua "Forgot password", DEBT-183). Thất bại callback ⇒ `AUTH_REAUTH_FAILED` reason `session_mismatch`|`identity_mismatch`|`locked`, metadata `{provider, via: federation}`.

### 9.10 Multi-tenancy & cách ly cross-tenant

```
Tenant { id, name, ... }
UserTenant { userId, tenantId, status, roles[], createdAt }
Client { ..., tenantId }
```

- `User` không gắn cứng `tenantId` trực tiếp vì một user có thể thuộc nhiều tenant (giống mô hình workspace) — dùng `UserTenant` làm bảng trung gian.
- `/authorize` và `/token` tự resolve tenant từ `client_id` đang xử lý — không cần đưa tenant vào URL.
- Ban đầu dùng chung một bộ JWKS cho mọi tenant; chỉ tách key riêng theo tenant nếu sau này cần cách ly bảo mật giữa các tổ chức.
- **Ràng buộc bắt buộc**: tenant context luôn phải suy ra từ phiên đã xác thực và đã authorize — **không bao giờ tin `tenantId` do client tự gửi lên** (ví dụ không tin `req.body.tenantId`). Mọi query nhạy cảm bắt buộc có ràng buộc tenant tường minh, ví dụ `findClient({ clientId, tenantId })` chứ không phải `findClient({ clientId })` rồi mới kiểm tra sau.
- User thuộc Tenant A không được cấp quyền cho Client thuộc Tenant B dưới bất kỳ hình thức nào: authorization, consent, cấp token, hay truy cập admin.

### 9.11 Admin control-plane security

Phần quản trị client/resource là hạ tầng điều khiển của toàn bộ hệ thống định danh — nếu bị chiếm quyền, toàn bộ OAuth security có thể bị vô hiệu hoá hoàn toàn (ví dụ attacker đổi `redirect_uris` của một client thành domain của chính họ để cướp authorization code). Các thao tác sau bắt buộc yêu cầu **step-up re-authentication** (và MFA khi tính năng này được bật) trước khi thực hiện, cộng với audit log đầy đủ, và nên cân nhắc dual-approval ở môi trường production thực sự nhạy cảm:

- Thay đổi `redirect_uris`
- Rotate hoặc tạo mới client secret
- Thay đổi `allowedResources` / quyền truy cập resource
- Thay đổi vai trò của một admin khác

**Khoá tài khoản theo mức (run 56, DEBT-147/153)**: admin lock lưu `adminLockLevel` (`tenant_admin`/`super_admin`) cùng câu ghi với `lockedUntil` = sentinel. tenant_admin không mở và không hạ mức khoá do super_admin đặt (403 `forbidden`, audit `ADMIN_USER_UNLOCKED failure reason:'locked_by_super_admin'`); sentinel cũ không có mức được coi là mức super_admin. Unlock là một `findOneAndUpdate` có điều kiện mức trong filter, audit `UNLOCKED success` tính từ document **trước** câu ghi (đúng 1 event cho mỗi lần mở khoá thật). Lock (run 56 retry, DEBT-420/421): `ADMIN_USER_LOCKED success {level}` = **đã ghi khoá**, ghi ngay sau câu ghi (trước revoke) để trail khớp DB khi lock ∥ unlock; việc thu hồi phiên/refresh family là event riêng `SESSION_REVOKED success {scope:'all', count, via:'lock'}` chỉ ghi khi revoke xong; revoke lỗi ⇒ `ADMIN_USER_LOCKED failure revoke_failed` + 5xx (retry idempotent). Thứ tự (run 57, DEBT-420/422): mỗi câu ghi admin lock/unlock đặt trong CÙNG câu update mốc `users.adminLockMarkAt = max(now, mốc cũ + 1 ms)` (`now` = giờ Node chụp trước câu ghi) ⇒ mốc tăng chặt theo user đúng thứ tự Mongo áp dụng câu ghi; `timestamp` của `ADMIN_USER_LOCKED/UNLOCKED success` = đúng mốc đó, các event đi sau trong request lock (`LOCKED failure revoke_failed`, `SESSION_REVOKED via:'lock'`) có `timestamp = max(now, mốc + 1 ms)`. Admin API sắp audit theo `(timestamp desc, _id desc)`, cursor `{t, i:_id hex}` (cursor cũ `{t, e}` ⇒ 400 `invalid_request`). Event cùng ms nhưng do instance khác ghi có thứ tự ổn định nhưng tuỳ ý (DEBT-425); lock/unlock cùng user không bao giờ trùng ms.

**Luôn còn ≥ 1 super_admin active (run 69, DEBT-142/149)**: sau mọi commit, tenant nào đang có super_admin active (membership `active` có `super_admin`, user tồn tại, không bị admin lock — khoá tạm do sai mật khẩu vẫn tính) vẫn còn ít nhất một. `PATCH /admin/users/:id/roles` bởi super_admin bỏ `super_admin` và `POST /admin/users/:id/lock` bởi super_admin (khoá = vô hiệu ở mọi tenant) chạy trong một transaction Mongo (snapshot, majority) kèm câu "touch" chung (`$inc superAdminGuard` trên mọi membership super_admin active của tenant liên quan) rồi mới đếm ⇒ hai thao tác chéo đồng thời không thể cùng thắng. Vi phạm ⇒ 409 `conflict` mô tả cố định (không id/số đếm), không ghi gì, audit `ADMIN_USER_ROLES_CHANGED`/`ADMIN_USER_LOCKED` `failure reason:'last_super_admin'`; lỗi DB/standalone ⇒ 5xx, không ghi. Thứ tự kiểm: 404 → tự thao tác 403 → non-super 403 → 409. `PATCH roles` chỉ thay vai trò admin (`tenant_admin`/`super_admin`), giữ nguyên vai trò khác (một câu pipeline nguyên tử); audit diff và response tính trên vai trò sau ghi.

**Cấp secret song song với cấp `admin` (run 56, DEBT-166)**: tenant_admin cấp secret ⇒ sau khi insert, server đọc lại client; client đã thành admin-capable ⇒ revoke chính version vừa tạo, audit `CLIENT_SECRET_CREATED|ROTATED failure reason:'admin_granted_concurrently'`, 403, không trả plaintext.

**Disable rồi enable lại client (run 56, DEBT-209/156)**: lệnh disable ghi `clients.lastDisabledAt` cùng câu với `disabledAt` (enable không xoá). Authorization code mang `issuedAt` (ms); mọi artefact tạo tại `t <= lastDisabledAt + CLIENT_DISABLE_MARGIN_MS` (5 s, phủ `/authorize` đang dở và lệch đồng hồ giữa instance) vẫn chết sau khi enable: code (`/token` cổng trước ký + re-check sau insert family, `invalid_grant` reason `client_disabled`), access token (`iat`, ở `/introspect`, `/userinfo`, demo, `AdminTokenGuard`), AuthorizeRequestContext (`createdAt`, trang 400 first-party, không redirect). Dữ liệu cũ: client không có `lastDisabledAt` ⇒ như trước; code không `issuedAt` ⇒ coi là 0. **Chấp nhận**: resource server tự verify JWT cục bộ vẫn tin AT tới `exp` (≤ 15') sau disable — muốn tức thời phải dùng `/introspect`.

### 9.12 Account enumeration prevention

Các endpoint `/login`, `/register`, `/password/reset`, `/password/verify-email` không được trả response khác biệt giữa "tài khoản không tồn tại" và các trường hợp khác (ví dụ "sai mật khẩu"). Cụ thể, `/password/reset` luôn trả cùng một thông điệp ("nếu email tồn tại, một email đã được gửi") bất kể email đó có tồn tại trong hệ thống hay không, và luôn áp dụng rate limit đa chiều (IP + email + device) như nhau cho cả hai trường hợp.

### 9.13 DPoP — ghi nhận cho tương lai, không bắt buộc ở MVP

Hiện tại access token dùng dạng bearer thông thường (`Authorization: Bearer <JWT>`), phù hợp vì hệ thống chủ yếu là web browser + backend API. RFC 9700 khuyến nghị cân nhắc sender-constrained access token (DPoP theo RFC 9449, hoặc mTLS) để giảm thiệt hại khi token bị đánh cắp — nhưng chỉ thực sự cần thiết khi có thêm mobile app, desktop app, hoặc public SPA/game client trong tương lai. Xếp mục này ở mức P2, cân nhắc nâng lên P1 khi hệ sinh thái client mở rộng.

## 10. Data model chính

- **User**: `email`, hashed password (argon2), `profile`, `mfaSecret` (placeholder, chưa bật), `emailVerifiedAt`, `failedLoginCount`, `lockedUntil`, `adminLockLevel` (mức admin lock, 9.11), `adminLockMarkAt` (mốc tăng chặt của câu ghi admin lock/unlock = timestamp audit của chúng, 9.11; nội bộ, không ra API)
- **FederatedIdentity** (collection riêng): `userId`, `provider`, `providerId`, `email`, `emailVerified`, `createdAt`, `lastLoginAt`
- **Client**: `client_id`, `clientType` (`public`/`confidential`), `token_endpoint_auth_method`, `redirect_uris[]`, `allowedCorsOrigins[]`, `allowedResources[]`, `scopes[]`, `tenantId`, `disabledAt`, `lastDisabledAt` (9.11)
- **ClientCredential**: `clientId`, `secretHash`, `version`, `createdAt`, `expiresAt`, `revokedAt`
- **Resource**: `resourceId`, `identifier` (absolute URI, unique), `scopes[]`
- **AuthorizationCode** (Redis, atomic consume+bind — mục 9.5): `clientId`, `redirectUri`, `codeChallenge`, `resource`, `scope`, `nonce`, `userId`, `issuedAt` (9.11), TTL 60s, single-use
- **AuthorizeRequestContext** (Redis, TTL 5–10 phút, single-use): `clientId`, `redirectUri`, `codeChallenge`, `scope`, `resource`, `originalState`, `nonce`
- **RefreshToken**: `tokenHash` (không lưu plaintext), `familyId`, `parentId`, `userId`, `clientId`, `scope[]`, `resource`, `issuedAt`, `expiresAt`, `revokedAt`, `replacedBy`, `reuseDetectedAt`, `familyRevokedAt` (đóng dấu bởi MỌI đường revoke family — reuse lẫn `/revoke` — trước khi revoke, để một `rotate` song song re-read thấy và tự revoke hậu duệ; INV-11 race close), `deviceId`, `ip`, `userAgent`
- **PasswordResetToken / EmailVerificationToken**: `tokenHash`, `userId`, `expiresAt`, `usedAt`
- **Consent**: `userId`, `clientId`, `grantedScopes[]`, `policyVersion`, `termsVersion`, `grantedAt`, `updatedAt`, `revokedAt`
- **Tenant**: `id`, `name`
- **UserTenant**: `userId`, `tenantId`, `status`, `roles[]`, `createdAt`
- **AuditLog**: `eventId`, `timestamp`, `actorType`, `actorId`, `tenantId`, `action`, `targetType`, `targetId`, `clientId`, `ip`, `userAgent`, `requestId`, `result`, `reason`, `metadata` — không bao giờ log password/token/secret. Admin API đọc theo thứ tự `(timestamp desc, _id desc)` (run 57). **Thời hạn lưu (run 71, DEBT-344)**: `AUDIT_RETENTION_DAYS` (mặc định 180, chỉ chữ số, 30–3650; sai ⇒ không boot) — TTL index trên `timestamp` (Mongo xoá event cũ hơn N ngày; đổi giá trị chỉ có hiệu lực sau `db:sync-indexes`). **Che theo viewer (đọc mỗi request, áp cả dữ liệu cũ, che ở BE)**: viewer có vai trò `super_admin` trong membership tenant của token thấy nguyên `ip`/`userAgent`; mọi admin khác nhận `ip` = tiền tố mạng (IPv4 `/24`, IPv6 `/48`, IPv4-mapped đổi sang IPv4 trước; không parse được hoặc thiếu ⇒ vắng `ip`, không bao giờ trả chuỗi gốc) và KHÔNG có key `userAgent`. `GET /admin/audit` không có filter/sort theo `ip`/`userAgent` (tránh oracle); nếu thêm sau này ⇒ chỉ super_admin. Các event quan trọng cần alert riêng: `TOKEN_REUSE_DETECTED`, `SIGNING_KEY_ROTATED` (đặc biệt khi là emergency rotation), và mọi thao tác admin control-plane (9.11). Danh sách action tham khảo: `AUTH_LOGIN_SUCCESS`, `AUTH_LOGIN_FAILED`, `AUTH_ACCOUNT_LOCKED`, `OAUTH_AUTHORIZE`, `OAUTH_CONSENT_GRANTED`, `OAUTH_CONSENT_DENIED`, `TOKEN_ISSUED`, `TOKEN_REFRESHED`, `TOKEN_REUSE_DETECTED`, `TOKEN_REVOKED`, `CLIENT_SECRET_CREATED`, `CLIENT_SECRET_ROTATED`, `CLIENT_SECRET_REVOKED`, `REDIRECT_URI_CHANGED`, `SIGNING_KEY_CREATED`, `SIGNING_KEY_ROTATED`, `ACCOUNT_LINKED`, `ACCOUNT_UNLINKED`, `ADMIN_CLIENT_CREATED`, `ADMIN_CLIENT_UPDATED`. `SIGNING_KEY_CREATED` không do app phát (run 58, DEBT-160): prod key do ops tạo trong Vault (audit device của Vault); mỗi rotation phát `SIGNING_KEY_ROTATED` (`targetId` = kid mới); dev `LocalKeyProvider` tạo key đầu lúc boot không audit.

### MongoDB index

```
User:                    unique(email)
FederatedIdentity:        unique(provider, providerId)
Client:                   unique(clientId)
ClientCredential:         index(clientId, version)
Resource:                 unique(identifier)
Consent:                  unique(userId, clientId)
RefreshToken:             unique(tokenHash), index(userId, clientId), index(familyId), index(expiresAt)
PasswordResetToken:       unique(tokenHash)
EmailVerificationToken:   unique(tokenHash)
AuditLog:                 index(timestamp) TTL = AUDIT_RETENTION_DAYS × 86400 s (run 71), index(userId), index(clientId), index(action)
```
Nếu multi-tenant kích hoạt: thêm `unique(tenantId, email)`, `unique(tenantId, clientId)`.

## 11. Danh sách endpoint

| Endpoint | Method | Ghi chú |
|---|---|---|
| `/authorize` | GET | nonce carry, PKCE S256, redirect_uri exact match, resource binding, tạo AuthorizeRequestContext, `iss` trong redirect response |
| `/token` | POST | atomic consume+bind cho authorization code; atomic rotation (hash-based) cho refresh token; rate limit client auth theo lần thất bại (IP và client_id+IP, chung bucket với /revoke, /introspect), kiểm trước verify secret (429 temporarily_unavailable + Retry-After) |
| `/userinfo` | GET | trả claims theo scope, verify access token qua JWKS + liveness (client/aud/user, phiên sid chưa bị chấm dứt) |
| `/introspect` | POST | kiểm tra token real-time (RFC 7662): authz caller trước, rồi liveness (client/aud/user, phiên sid chưa bị chấm dứt; refresh: family còn active); chung rate limit client auth với /token |
| `/.well-known/openid-configuration` | GET | discovery, xem mục 12 |
| `/jwks.json` | GET | public key, nguồn từ KMS |
| `/consent` | GET/POST | hiển thị & xử lý quyết định consent, hỗ trợ `prompt` |
| `/auth/google`, `/auth/github` (+ `/callback`) | GET | identity broker, static provider, state riêng cho leg này |
| `/login`, `/register` | POST | rate limit đa chiều, chống account enumeration |
| `/password/reset`, `/password/verify-email` | POST | atomic single-use token, response đồng nhất bất kể tài khoản tồn tại hay không |
| `/revoke` | POST | thu hồi refresh token/family theo thiết bị; chung rate limit client auth với /token |
| `/logout` | GET/POST | GET = xác nhận/khởi tạo RP logout, POST = destructive (local); `POST /logout?scope=all` = global logout |

## 12. Discovery endpoint

```json
{
  "issuer": "https://id.example.com",
  "authorization_endpoint": "https://id.example.com/authorize",
  "token_endpoint": "https://id.example.com/token",
  "userinfo_endpoint": "https://id.example.com/userinfo",
  "jwks_uri": "https://id.example.com/jwks.json",
  "end_session_endpoint": "https://id.example.com/logout",
  "response_types_supported": ["code"],
  "grant_types_supported": ["authorization_code", "refresh_token"],
  "subject_types_supported": ["public"],
  "id_token_signing_alg_values_supported": ["RS256"],
  "scopes_supported": ["openid", "profile", "email"],
  "claims_supported": ["iss", "sub", "aud", "exp", "iat", "auth_time", "nonce", "acr", "amr"],
  "code_challenge_methods_supported": ["S256"],
  "token_endpoint_auth_methods_supported": ["client_secret_basic", "none"]
}
```

## 13. Quy trình xây dựng A-Z

1. Khởi tạo project (NestJS + FastifyAdapter), ConfigModule (Joi/Zod), kết nối MongoDB (Mongoose) + Redis (ioredis)
2. Data model & index đầy đủ — bao gồm `Resource`, `ClientCredential`, `RefreshToken.tokenHash`, `PasswordResetToken`/`EmailVerificationToken`
3. Key management qua KMS/Vault, endpoint `/jwks.json` (RS256), thiết kế sẵn quy trình rotation thông thường và emergency
4. Module `clients` + `resources` — CRUD (admin-only), `clientType`, `token_endpoint_auth_method`, `redirect_uris` exact match, `allowedCorsOrigins`, `allowedResources` registry
5. Module `authentication` — đăng ký/đăng nhập, hash password (argon2), email verification & password reset với atomic single-use token, account lockout, chống enumeration, rate limit đa chiều
6. Endpoint `/authorize` — validate đầy đủ tham số, tạo `AuthorizeRequestContext`, resource binding, `iss` trong redirect response
7. Module `sessions` — cookie bảo mật, session fixation protection, idle/absolute timeout
8. Endpoint `/token` — Lua script atomic consume+bind cho authorization code; atomic rotation hash-based cho refresh token; access token có `aud` = resource đã bind
9. Module `consent` — chốt semantic scope trước khi code (9.4), versioning, xử lý `prompt`
10. Module `federation` — Google/GitHub (static provider), account linking yêu cầu re-auth
11. `/userinfo`, discovery đầy đủ, `/introspect`
12. `/logout` — local vs global, GET/POST semantics, RP-initiated + front-channel (back-channel có thể làm sau)
13. Module `admin` — step-up re-authentication cho thao tác nhạy cảm
14. Rate limiting & hardening hạ tầng (helmet, CORS theo `allowedCorsOrigins`, HTTPS bắt buộc)
15. Testing — security test matrix đầy đủ (mục 14)
16. Observability — Pino structured log (redact), Prometheus metrics, AuditLog mở rộng + alerting cho sự kiện nhạy cảm
17. CI/CD & triển khai — lint → test → build Docker image → deploy; secrets qua Vault/Secrets Manager; Redis Sentinel/Cluster; health check readiness/liveness
18. Vận hành sau launch — lịch rotate key/secret định kỳ, backup MongoDB + test restore, alert khi tỷ lệ lỗi `/token` bất thường, cookie topology test theo domain thực tế trước mỗi lần thêm app mới

## 14. Security test matrix

```
Authorization code:
  code reuse (kể cả 2 request đến cùng lúc) · expired code ·
  request /token với client_id/redirect_uri SAI không được làm mất hiệu lực
    code hợp lệ cho request đúng sau đó (premature consumption test) ·
  wrong code_verifier · PKCE "plain" bị reject · resource ngoài grant gốc bị reject

Refresh token:
  rotation atomic dưới concurrent request (không sinh ra 2 token hợp lệ từ 1 token gốc) ·
  reuse detected qua tra cứu hash → revoke cả family ·
  refresh không thể đổi sang scope/resource khác với grant gốc ·
  expired token bị reject

Resource:
  client xin resource ngoài allowedResources[] → reject ·
  token phát hành cho Resource A bị Resource B reject (audience mismatch)

Mix-up & issuer:
  RP nhận iss trong redirect response và so khớp đúng issuer đã cấu hình ·
  iss trong token khớp cấu hình

state/nonce:
  state được echo nguyên vẹn, không bị IdP dùng sai mục đích ·
  ID Token luôn chứa đúng nonce đã gửi trong request

Session:
  fixation (session ID đổi sau login) · expired session ·
  GET /logout không có side-effect huỷ session ·
  CSRF trên POST /logout bị chặn ·
  local logout không ảnh hưởng session của thiết bị khác; global logout revoke toàn bộ ·
  access token có sid inactive ngay sau logout/revoke phiên tại /introspect & /userinfo ·
  phiên idle-expire không chặn refresh/offline_access ·
  code mint trước logout bị từ chối ở /token ·
  reset mật khẩu ⇒ refresh token cũ `invalid_grant` · re-login/absolute-expiry không làm AT/refresh `offline_access` inactive · logout chen giữa lúc `/token` đổi code ⇒ không family nào sống sót

Account & enumeration:
  duplicate email · social account linking yêu cầu re-auth · unverified email ·
  brute force đa chiều (IP/account/device) ·
  /login, /register, /password/reset trả response đồng nhất dù tài khoản tồn tại hay không ·
  password reset/email verification token atomic single-use dưới concurrent request

Multi-tenant:
  cross-tenant token issuance · cross-tenant consent ·
  cross-tenant client access · cross-tenant admin access

Admin control-plane:
  đổi redirect_uri/secret/resource permission yêu cầu step-up re-auth,
  thất bại nếu không có xác thực gần đây

Cookie & bảo mật chung:
  hành vi cookie thực tế theo từng cặp domain (app subdomain vs domain riêng),
  test trên Safari/Firefox/Chrome ·
  CSRF · XSS · open redirect · SSRF (federation provider tĩnh, không cho tuỳ ý cấu hình URL)
```

## 15. Security Invariants

1. Authorization code chỉ dùng một lần.
2. Authorization code hết hạn trong 60 giây.
3. PKCE S256 bắt buộc với mọi client dùng authorization code flow; không hỗ trợ `plain`.
4. `redirect_uri` phải khớp chính xác tuyệt đối với URI đã đăng ký — cấm wildcard dưới mọi hình thức.
5. ID Token phải chứa `nonce` do RP gửi trong request `/authorize`; IdP mang giá trị này vào token không đổi.
6. RP (client) chịu trách nhiệm validate `nonce` trong ID Token nhận được khớp với giá trị đã gửi ban đầu — đây không phải trách nhiệm của IdP.
7. `aud` của ID Token phải bằng `client_id`.
8. `aud` của Access Token phải bằng định danh của resource server dự định.
9. `iss` phải bằng issuer đã cấu hình; RP nên validate `iss` cả trong redirect response lẫn trong token để chống mix-up attack.
10. Refresh token được rotate ở mỗi lần dùng thành công; rotation phải atomic, tra cứu bằng hash của giá trị bí mật — không phải bằng ID có thể đoán được.
11. Refresh token đã revoke bị dùng lại là dấu hiệu reuse — phải revoke toàn bộ token family và buộc đăng nhập lại (strict rotation, không có grace-period retry).
12. Refresh token chỉ được cấp lại đúng `scope`/`resource` của grant gốc trong cùng family — không được mở rộng phạm vi khi refresh.
13. Authorization-code consumption phải atomic **và** phải bind/validate `client_id` + `redirect_uri` + PKCE challenge trong cùng một bước trước khi xoá khỏi store — một request `/token` không hợp lệ không được phép làm mất hiệu lực một code hợp lệ khác.
14. `resource` phải là absolute URI, không có fragment, và phải nằm trong `allowedResources[]` đã đăng ký cho client đó.
15. Một authorization grant chỉ bind với đúng một resource (quy tắc MVP).
16. Session ID là opaque, ngẫu nhiên, gắn cờ `HttpOnly` và `Secure`.
17. Session ID được cấp mới ngay sau khi xác thực thành công, không tái sử dụng session ID trước đó (chống session fixation).
18. Client secret không bao giờ lưu dạng plaintext; hỗ trợ rotation có overlap version.
19. Signing private key không bao giờ expose qua API; lưu trữ trong KMS/Vault, không lưu trong MongoDB.
20. Token OAuth/OIDC, mật khẩu, và client secret không bao giờ ghi vào log ứng dụng.
21. Public client bắt buộc dùng PKCE, vì không có `client_secret` nào thực sự bảo mật được ở phía client.
22. Account linking với danh tính liên kết (Google/GitHub) yêu cầu hành động xác thực rõ ràng của user đối với tài khoản local đã tồn tại — không tự động liên kết chỉ vì email trùng.
23. Federation provider chỉ được cấu hình tĩnh trong code ở giai đoạn MVP — không cho phép discovery URL do người dùng hoặc tenant tự nhập, để tránh SSRF.
24. Tenant context bắt buộc suy ra từ phiên đã xác thực và authorize — không bao giờ tin `tenantId` do client tự gửi lên; mọi query nhạy cảm phải có ràng buộc tenant tường minh ngay trong câu truy vấn.
25. Mọi thao tác nhạy cảm về bảo mật (đăng nhập, revoke, đổi cấu hình client, rotate key...) đều phải sinh audit event, không log giá trị bí mật trong event đó.
26. Thao tác quản trị nhạy cảm (đổi `redirect_uris`, rotate client secret, đổi quyền truy cập resource) bắt buộc step-up re-authentication trước khi thực hiện, ngoài audit thông thường.
27. `/login`, `/register`, `/password/reset`, `/password/verify-email` không được trả response khác biệt giữa "tài khoản không tồn tại" và các trường hợp khác, nhằm chống account enumeration.
28. Access token mang `sid` của một phiên đã bị **chấm dứt chủ động** (logout, thu hồi thiết bị, reset mật khẩu) phải bị `/introspect` và `/userinfo` coi là không hợp lệ ngay lập tức; phiên hết hạn tự nhiên hoặc bị thay khi đăng nhập lại không thuộc diện này. Lỗi hạ tầng khi kiểm là fail-closed.
29. `/token` chỉ đổi authorization code khi phiên `sessionRef` gắn với code còn sống, kiểm **cả trước và sau** khi tạo refresh family; code không mang `sessionRef` hoặc phiên đã kết thúc ⇒ `invalid_grant`, không trả token, và family vừa tạo (nếu có) bị revoke ngay. Kết hợp sweep ở §9.8, không tồn tại refresh family sống gắn với phiên đã bị chấm dứt chủ động.

## 16. Ưu tiên triển khai

**P0 — bắt buộc trước khi implementation**: nonce (đúng trách nhiệm RP/IdP) · PKCE S256 bắt buộc · redirect_uri exact match · atomic authorization-code consume kèm binding validation · atomic refresh-token rotation (tra cứu bằng hash) + reuse detection · refresh token bind `scope`/`resource` gốc · resource-scoped audience theo registry `allowedResources[]` (1 grant = 1 resource) · tách claim ID Token/Access Token · validate `iss`/`aud` · session cookie bảo mật + fixation protection · phân biệt client public/confidential + auth method · quản lý khóa ký qua KMS/Vault · account linking an toàn (yêu cầu re-auth) · tenant context luôn từ session đã xác thực · admin control-plane có step-up re-authentication.

**P1**: `iss` trong authorization response (chống mix-up attack) · password reset/email verification atomic single-use · chống account enumeration · phân biệt local logout và global logout · emergency key rotation · client secret rotation có overlap version · CORS tách riêng khỏi redirect_uri · audit log mở rộng kèm alerting cho sự kiện nhạy cảm · Redis HA (Sentinel/Cluster) · discovery endpoint đầy đủ · hỗ trợ `prompt=none/login/consent` · cross-tenant test matrix · cookie topology test theo domain thực tế.

**P2**: DPoP (sender-constrained token) · mở rộng `/introspect` · back-channel logout · admin UI (thay vì chỉ API) · risk-based authentication · dynamic client registration · dual-approval cho thao tác admin đặc biệt nhạy cảm.

## 17. Việc cần quyết định tiếp theo

- [ ] Consent scope: `user × client` hay `user × tenant × client × resource`?
- [ ] Grace period cụ thể khi rotate client secret (ví dụ 24 giờ hay 7 ngày?)
- [ ] Thời hạn cụ thể: access token (đề xuất 15 phút), refresh token (đề xuất 30 ngày sliding + rotation), idle session (đề xuất 8 giờ), absolute session (đề xuất 30 ngày)
- [ ] Quy ước đặt `identifier` cho từng Resource — dùng domain thật hay URN nội bộ?
- [ ] Danh sách domain thực tế của các app để lập cookie topology test matrix trước launch
- [ ] Redis: Sentinel hay Cluster, hạ tầng self-host hay managed
- [ ] KMS/Vault: dùng dịch vụ cloud-managed (AWS KMS, GCP KMS) hay self-host Vault
- [ ] Có cần dual-approval cho thao tác admin nhạy cảm ở production hay chỉ step-up re-auth là đủ?
- [ ] Thời điểm nâng DPoP từ P2 lên P1 (khi nào hệ thống có thêm mobile app hoặc public SPA/game client?)
- [ ] Ai sẽ là admin quản lý client/resource — cần admin UI hay chỉ dùng API/Postman ở giai đoạn đầu?
