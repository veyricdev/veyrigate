# Runbook — Deploy (sso-idp backend)

> File bền (không nằm trong thư mục run). Ghi các bước vận hành bắt buộc khi deploy,
> đặc biệt khi schema/index thay đổi. Mọi bước **fail-closed**: nếu một bước lỗi, **dừng
> deploy** và xử lý thủ công theo đúng mục dưới — KHÔNG tự xoá dữ liệu người dùng.

## 1. Đồng bộ index Mongo (`db:sync-indexes`)

`syncIndexes()` **build** index còn thiếu và **drop** index không còn khai báo trong schema.
Lệnh:

```bash
pnpm --filter be build          # cần dist/ để chạy CLI (CJS)
pnpm --filter be db:sync-indexes
```

CLI đọc `MONGO_URI` từ env (`--env-file-if-exists=.env`), chạy `syncAllIndexes` cho mọi model
trong `be/src/database/mongo/models.ts`, in ra index đã drop theo từng model, rồi thoát.
Lỗi bất kỳ ⇒ exit code 1 (deploy dừng).

**Run 28 (B6.3b) — index audit mới.** `AuditLog` thêm index ghép
`{tenantId: 1, timestamp: -1, eventId: -1}` (`tenantId_1_timestamp_-1_eventId_-1`) cho
`GET /admin/audit`. Không unique ⇒ không cần dọn dữ liệu trước; chỉ cần chạy
`db:sync-indexes` như trên (build index trên collection lớn có thể mất thời gian — chạy trước
rollout). Xác minh: `db.auditlogs.getIndexes()` có đúng key trên.

**Run 57 (DEBT-422) — thay index audit.** `GET /admin/audit` sắp theo `(timestamp desc, _id desc)`;
index ghép đổi thành `{tenantId: 1, timestamp: -1, _id: -1}`. `db:sync-indexes` build index mới và
**drop** `tenantId_1_timestamp_-1_eventId_-1`. Chạy trước rollout (prod `autoIndex:false`); thiếu index
thì kết quả vẫn đúng, chỉ chậm hơn. Cursor `after` phát hành trước deploy (`{t, e}`) trả 400
`invalid_request` — fe-admin hiện nút "First page". Xác minh: `getIndexes()` có key mới, không còn key cũ.

**Run 71 (DEBT-344) — thời hạn lưu audit (TTL).** Index `timestamp_1` của `auditlogs` thành TTL
`expireAfterSeconds = AUDIT_RETENTION_DAYS × 86400` (mặc định 180 ngày = `15552000`; khoảng 30–3650).
- `db:sync-indexes` đổi TTL **tại chỗ** bằng `collMod` (không drop/rebuild, không có cửa sổ thiếu index)
  trước `syncIndexes()`; output phải là `AuditLog: synced` (không có `dropped [timestamp_1]`). `collMod`
  lỗi ⇒ exit 1, KHÔNG fallback drop/recreate. Quyền: `collMod` thuộc `dbAdmin` (như createIndex/dropIndex).
- ⚠ **Lần chạy đầu XOÁ VĨNH VIỄN mọi event cũ hơn N ngày — không hoàn tác.** Có nghĩa vụ lưu giữ
  (pháp lý/hợp đồng) ⇒ **export trước** (vd. `mongoexport --collection auditlogs --query
  '{"timestamp":{"$lt":{"$date":"<now - N ngày>"}}}'`) và lưu nơi có retention riêng.
- TTL monitor của Mongo chạy ~60 s/lần và xoá theo lô ⇒ lần đầu trên collection lớn tốn I/O: chạy giờ
  thấp điểm, theo dõi tải.
- Xác minh: `db.auditlogs.getIndexes()` có `{ key: { timestamp: 1 }, name: 'timestamp_1',
  expireAfterSeconds: <N × 86400> }`; index cursor run 57 còn nguyên.
- **Đổi `AUDIT_RETENTION_DAYS` chỉ có hiệu lực sau khi chạy lại `db:sync-indexes`** (prod `autoIndex:false`;
  app không tự đổi index). Rút ngắn N ⇒ lại xoá vĩnh viễn phần vượt ngưỡng.
- Dev `sso-idp`: người dùng tự chạy `pnpm -C be db:sync-indexes` (cũng trước `db:seed`: seed chỉ
  `createIndexes`, gặp `timestamp_1` cũ không TTL sẽ lỗi IndexOptionsConflict).

## 2. Di trú index `Consent` M3→M4 (DEBT-028)

**Bối cảnh.** Q1 đổi khoá consent từ `{userId, clientId}` sang
`{userId, clientId, resource}` (unique). Môi trường đã deploy trước đó mang index cũ
`{userId, clientId}`; schema hiện tại khai `{userId, clientId, resource}` unique
(`be/src/modules/oauth/consent/schemas/consent.schema.ts`). `db:sync-indexes` sẽ:

- **drop** `userId_1_clientId_1` (index cũ, không còn khai báo), và
- **build** `userId_1_clientId_1_resource_1` unique (index mới).

### 2a. Backfill `resource` TRƯỚC khi sync (bắt buộc)

Doc consent cũ **không có field `resource`**. Unique index coi `resource` thiếu là `null`,
khác với sentinel `''` mà service dùng (`ConsentService.normalizeResource` map `undefined → ''`).
Nếu không backfill, lookup `find()`/`isCovered()` theo `resource:''` sẽ KHÔNG thấy doc cũ ⇒
ép re-consent (fail-closed nhưng gây UX xấu). Chạy backfill trước khi sync:

```js
// mongosh "mongodb://<hosts>/<DB>?replicaSet=rs0&authSource=admin" -u <user>   (URI không credential, mongosh hỏi mật khẩu — DEBT-258)
db.consents.updateMany({ resource: { $exists: false } }, { $set: { resource: '' } });
```

### 2b. Kiểm duplicate theo khoá mới TRƯỚC khi build unique index (bắt buộc)

Dữ liệu cũ có thể có >1 doc trùng `{userId, clientId, resource}` (sau backfill) ⇒ build unique
index sẽ **FAIL (E11000)**. `syncAllIndexes` fail-closed: ném lỗi, **không** xoá doc nào.
Kiểm trước:

```js
// mongosh "mongodb://<hosts>/<DB>?replicaSet=rs0&authSource=admin" -u <user> — liệt kê nhóm vi phạm (count > 1) theo khoá mới
db.consents.aggregate([
  { $group: {
      _id: { userId: '$userId', clientId: '$clientId', resource: { $ifNull: ['$resource', ''] } },
      count: { $sum: 1 },
      ids: { $push: '$_id' },
  } },
  { $match: { count: { $gt: 1 } } },
]);
```

- Kết quả rỗng ⇒ an toàn, chạy `db:sync-indexes`.
- Có nhóm `count > 1` ⇒ **DỪNG**. Hợp nhất thủ công (giữ doc có `grantedScopes` hợp nhất /
  `updatedAt` mới nhất, revoke/xoá doc dư) theo chính sách sản phẩm. **KHÔNG** để script tự xoá.
  Sau khi dọn, chạy lại 2b rồi mới sync.

#### Nếu `db:sync-indexes` đã chạy và FAIL E11000 (phục hồi)

`syncIndexes()` (mongoose 9) **drop index cũ TRƯỚC** khi build index mới. Khi build lỗi:

- `consents` **không còn unique index nào** (`userId_1_clientId_1` đã drop, `userId_1_clientId_1_resource_1` chưa có) — kiểm bằng `db.consents.getIndexes()` (chỉ còn `_id_`).
- Các model đứng SAU `Consent` trong `be/src/database/mongo/models.ts` **chưa được sync**.
- Không doc nào bị xoá.

Phục hồi (theo thứ tự, không bỏ bước):
1. **Không rollout** tiến trình ứng dụng mới; nếu bản cũ đang chạy, giữ nhưng coi khoảng này là có thể phát sinh duplicate mới.
2. Chạy lại truy vấn 2b, hợp nhất thủ công các nhóm `count > 1` (như trên).
3. Chạy lại 2b ⇒ phải rỗng (nếu không, lặp bước 2 — app cũ có thể vừa ghi thêm).
4. `pnpm --filter be db:sync-indexes` ⇒ exit 0.
5. Xác minh 2c. Chỉ khi 2c đúng mới sang bước 5–6 của §4.

### 2c. Xác minh sau sync

```js
// mongosh "mongodb://<hosts>/<DB>?replicaSet=rs0&authSource=admin" -u <user>   (URI không credential, mongosh hỏi mật khẩu — DEBT-258)
db.consents.getIndexes();
// Kỳ vọng: _id_ + userId_1_clientId_1_resource_1 (unique: true); KHÔNG còn userId_1_clientId_1.
```

Bằng chứng tự động: `be/test/indexes.int-spec.ts` — mô phỏng DB cũ (tạo index cũ rồi sync),
assert index cũ nằm trong danh sách `dropped.Consent`, index còn lại đúng khoá mới unique, và
sync fail-closed (E11000, không xoá doc) khi dữ liệu cũ vi phạm khoá mới.

## 2d. Index unique `ClientCredential {clientId, version}` (DEBT-021)

Run 20 đổi `{clientId:1, version:1}` thành **unique**. `syncIndexes` sẽ drop index non-unique cùng tên rồi build unique.
Kiểm duplicate TRƯỚC khi sync:

```js
db.clientcredentials.aggregate([
  { $group: { _id: { clientId: '$clientId', version: '$version' }, count: { $sum: 1 }, ids: { $push: '$_id' } } },
  { $match: { count: { $gt: 1 } } },
]);
```

- Rỗng ⇒ sync. Có nhóm ⇒ DỪNG: với mỗi nhóm, đánh số lại version cho doc tạo sau (`version = max + 1`) hoặc revoke doc dư nếu là secret không ai dùng. KHÔNG xoá credential đang hợp lệ khi chưa xác nhận với chủ client.
- Nếu sync đã FAIL: `clientcredentials` mất index `{clientId, version}` (chỉ ảnh hưởng hiệu năng `verifySecret` + cho phép trùng tạm) ⇒ dọn rồi sync lại như mục phục hồi ở 2b. Lưu ý `ClientCredential` đứng TRƯỚC `Consent` trong `models.ts` ⇒ lỗi ở đây làm `Consent` và các model sau chưa được sync.

(Collection mặc định của model `ClientCredential` là `clientcredentials`; dev xác minh bằng `db.getCollectionNames()`.)

## 3. Redis — `maxmemory-policy noeviction` (DEBT-049)

Session, authorize-context, tombstone, one-time code sống trong Redis với TTL. Nếu Redis evict
key dưới áp lực bộ nhớ, phiên/tombstone/code có thể biến mất sớm ⇒ hành vi bảo mật lệch
(ví dụ tombstone mất ⇒ AT đã logout lại "sống"). Đặt chính sách **không evict** để key chỉ mất
theo TTL, không theo áp lực RAM:

```bash
redis-cli CONFIG GET maxmemory-policy        # kiểm hiện trạng
redis-cli CONFIG SET maxmemory-policy noeviction
# và ghi cố định trong redis.conf: maxmemory-policy noeviction
```

Giám sát `used_memory` vs `maxmemory`; với `noeviction`, Redis sẽ trả lỗi ghi khi đầy — hệ
fail-closed (thao tác ghi phiên/code lỗi rõ ràng) thay vì âm thầm mất dữ liệu bảo mật.

## 4. Thứ tự deploy đề xuất

0. Từ run 90 (D90.16, trước mỗi bản phát hành, trên máy dev/CI nội bộ, không phải production): `pnpm -C be build && timeout 25m node be/scripts/pentest/pentest.mjs --evidence docs/agile/sso-idp/runs/<run>/evidence` phải exit 0 (mọi check `must` xanh); ghi tên evidence `docs/agile/sso-idp/runs/<run>/evidence/pentest-*.json` vào ticket. Chạy SAU các bước cần Mailpit (E2E), vì lượt pentest gửi vài trăm thư (DEBT-664). Từ run 93 (D93.4–D93.6, DEBT-650): job CI `pentest` chạy harness mỗi push/PR với `--timing off` (bỏ nhóm đo thời gian `AUTHN-ENUM-TIME-*`, không ổn định trên runner dùng chung — DEBT-658; thay bằng `AUTHN-ENUM-SHAPE-*`), evidence là artifact CI `pentest-evidence` ⇒ CI xanh **không thay** lượt đầy đủ có đo thời gian chạy tay ở bước này.
0'. Từ run 96 (DEBT-675): commit phát hành phải có lượt CI `ci.yml` **xanh 9/9 trên đúng commit đó** (đặc biệt `be-image` và `fe-admin-image`: smoke image 11/14 check chỉ chạy trên CI, máy dev dùng hạ tầng chung không tạo container). Ghi số lượt CI vào ticket. CI đỏ hoặc bị huỷ (push mới đè, `cancel-in-progress`) ⇒ chạy lại trên commit phát hành, không phát hành từ commit khác. Branch protection `develop` bắt buộc 9 job này cho PR.
1. Backfill `resource` (2a).
2. Kiểm duplicate (2b) — rỗng mới tiếp.
2'. Kiểm duplicate ClientCredential (2d) — rỗng mới tiếp.
3. `pnpm --filter be build && pnpm --filter be db:sync-indexes` (1 + 2).
4. Xác minh index (2c).
5. Đặt `maxmemory-policy noeviction` (3) nếu chưa.
5'. Từ run 82: chạy truy vấn chỉ đọc `runbook-ops.md` §8 (scope ngoài RFC 6749 §3.3) — khác rỗng ⇒ dọn qua admin API trước, hoặc chấp nhận lần sửa kế tiếp của bản ghi đó sẽ `400`.
5''. Từ run 84: chạy truy vấn chỉ đọc `runbook-ops.md` §10 (email ngoài ngữ pháp D84.1), ghi `count` vào ticket deploy — xem §13.
6. Rollout tiến trình ứng dụng.
7. Từ run 91 (DEBT-666, điều kiện go-live (2)): trước khi mở đăng ký công khai, nạp `ops/prometheus/alerts.yml` vào Prometheus thật (có `SsoBackgroundWriteFailed` + `SsoAuthMailFailed`) và route tới receiver có người trực (Alertmanager do môi trường quyết định, DEBT-670); xử lý theo `runbook-ops.md` §13. Từ run 97 nạp lại file để có thêm `SsoAuditWriteFailed` (critical, `runbook-ops.md` §14), `SsoAdminAccessDenied` + `SsoAdminInvalidTokenHigh` (warning, §15), `SsoAdminRecovered` (critical, §3d), `SsoAdminBootstrapped` (warning, §16 bên dưới) và `SsoClientAuthGlobalLimit` (warning, `runbook-ops.md` §16); kiểm trên Prometheus (`/rules`) đủ các rule này. Trần toàn cục client auth miễn trừ theo IP nguồn ⇒ `TRUST_PROXY` phải đúng IP/CIDR của proxy (§5): tắt sau proxy thì botnet được miễn cùng RP, tin quá rộng thì giả được `X-Forwarded-For` (DEBT-710).
8. Từ run 91 (DEBT-671, D91.14): `/verify-email` đòi thêm mật khẩu tài khoản (sai 5 lần ⇒ link bị huỷ). Link xác minh gửi trước deploy vẫn dùng được, chỉ phải nhập mật khẩu; người không nhớ mật khẩu dùng `/forgot` (cũng xác minh email). Báo trước cho bộ phận hỗ trợ.
9. Từ run 91 (DEBT-651, D91.6): key Redis của authorization code đổi sang `authz_code:{<sha256>}` (hash tag, kèm dấu `authz_code_used:{…}` và denylist `at_revoked:<jti>`) ⇒ code đang bay lúc rollout (≤ 60 s) không đổi được, RP nhận `invalid_grant` và người dùng đăng nhập lại một lần. Không cần thao tác dữ liệu. AT thu hồi do code bị dùng lại chỉ bị từ chối ở IdP (`/introspect`, `/userinfo`, admin API); RS tự verify JWT cục bộ vẫn nhận tới `exp` (DEBT-669) ⇒ RS nhạy cảm nên introspect. **Hướng dẫn RP**: đổi mỗi code **đúng một lần**, không retry và không gửi song song cùng một code — lần đổi thứ hai (kể cả do RP tự retry) bị coi là dùng lại và thu hồi luôn token của lần đầu.

## 5. `TRUST_PROXY` khi chạy sau reverse proxy (DEBT-006)

`req.ip` là cơ sở của rate limit client auth theo IP (§6.3) và audit. Sau reverse proxy, nếu không
cấu hình, mọi client xuất hiện với IP của proxy ⇒ bucket theo IP thành **giới hạn toàn cục** (ai
cũng khoá được `/token`) và khoá `client_id|ip` trở thành khoá theo `client_id` trần ⇒ attacker
khoá được client hợp lệ.

- Đặt `TRUST_PROXY` = **đúng IP/CIDR của reverse proxy** (vd. `10.0.0.0/8`; danh sách phân tách
  bằng dấu phẩy). **Chỉ nhận IP/CIDR.**
- **Không dùng số hop.** Fastify 5 (`getTrustProxyFn`) âm thầm bỏ qua `trustProxy` dạng số
  (fail-closed, không xác thực được peer liền kề) ⇒ `req.ip` rơi về IP socket của proxy, bucket IP
  thành giới hạn toàn cục mà **không có cảnh báo**. Vì vậy app **từ chối khởi động** nếu `TRUST_PROXY`
  là một số — thông báo lỗi hướng dẫn đặt IP/CIDR của proxy.
- Thiếu/rỗng/`false` ⇒ mặc định TẮT (dùng IP socket). Chỉ dùng khi KHÔNG có proxy trước app. Từ run 98, production mà thiếu/rỗng ⇒ một dòng warn lúc boot; đặt `TRUST_PROXY=false` nếu chắc chắn không có proxy (DEBT-711).
- **TUYỆT ĐỐI không** `TRUST_PROXY=true` — tin mọi `X-Forwarded-For` ⇒ client spoof IP vượt
  bucket. App **từ chối khởi động** nếu gặp `true`, một số, hoặc IP/CIDR sai (`parseTrustProxy`).
- **`X-Request-ID` (run 91, DEBT-667 d, D91.10)**: app chỉ dùng `x-request-id` của request khi socket
  đến từ một địa chỉ thuộc `TRUST_PROXY`; mọi nguồn khác ⇒ sinh UUID mới. Reverse proxy phải **ghi đè**
  header, không chuyển tiếp nguyên header của client (nginx: `proxy_set_header X-Request-ID $request_id;`),
  nếu không client tự đặt được id tương quan trong audit/log.

## 6. Sau emergency rotate — kiểm `KEY_LOCAL_DIR` (DEBT-163, dev `LocalKeyProvider`)

Emergency rotate ghi `keys.json` mới rồi mới xoá PEM cũ (best-effort). Process chết giữa hai bước, hoặc
`rm` lỗi (log ERROR), có thể để lại `<oldKid>.pem` — **private key đã lộ** — trong thư mục.

- Sau `POST /admin/keys/rotate {mode:'emergency'}`: `KEY_LOCAL_DIR` chỉ còn `<newKid>.pem` + `keys.json`
  (`newKid` trong response/audit `SIGNING_KEY_ROTATED`).
- Khi khởi động, `LocalKeyProvider.init()` log **WARN** `Private key file(s) not in keys.json (orphans,
  not deleted): <kid>, ...` (chỉ kid, không đường dẫn/nội dung). Code **không tự xoá**.
- Xử lý: xác nhận kid **không** có trong `keys.json` và **chính là kid đã biết bị lộ** (`oldKid` của lần
  emergency) rồi mới xoá thủ công `<kid>.pem`. Thư mục dùng chung nhiều process ⇒ orphan khác có thể là
  PEM vừa tạo của process đang rotate: KHÔNG xoá kid không xác định được nguồn gốc.

## 7. fe-admin (BFF) — image & deploy

Image Node một process (`node serve.mjs`, srvx), đặt **sau reverse proxy TLS**. Không chứa `.env`,
key, `src/`, test hay devDependencies; chạy user `1000:1000`, rootfs read-only được.

**Build** (context = gốc repo; ignore = `fe-admin/Dockerfile.dockerignore`, allowlist):

```bash
docker build -f fe-admin/Dockerfile -t <registry>/veyrigate-fe-admin:<version> .
bash fe-admin/scripts/docker-smoke.sh <registry>/veyrigate-fe-admin:<version>   # 18 check, như CI `fe-admin-image`
```

**Build context fail-closed (DEBT-398)**: bước đầu stage `build` quét context qua bind mount (không tạo
layer) và **dừng build** nếu thấy `.env*`, `*.pem|key|p12|pfx`, `.npmrc`, `be/keys/`, `**/.keys/` (in tên
file, không in nội dung) ⇒ sửa `.dockerignore`, không xoá bước guard. Cần **BuildKit** (`RUN --mount`;
mặc định của `docker build` từ Docker 23). **Cấm** `--cache-to …,mode=max` ra registry hay bất cứ đâu
ngoài máy build (cache `max` chứa layer trung gian của stage `build`); nếu cần cache từ xa chỉ dùng
`mode=min` hoặc không export cache.

**Env** (chỉ từ môi trường process; image không đọc file `.env`, không có `--env-file`):

| Biến | Ghi chú |
|---|---|
| `OIDC_ISSUER`, `ADMIN_API_BASE_URL`, `APP_URL` | Bắt buộc `https` ở build prod. `APP_URL` là origin trần (không path, không `/` cuối) |
| `ADMIN_API_RESOURCE` | Resource indicator của admin API |
| `OIDC_CLIENT_ID` | Client confidential của fe-admin |
| `OIDC_CLIENT_SECRET`, `SESSION_SECRET` | ≥ 32 ký tự, ngẫu nhiên, lấy từ secret store; không đặt trong image/compose commit |
| `SESSION_REDIS_URL` | Chế độ standalone. Đặt **đúng một** trong `SESSION_REDIS_URL` / `SESSION_REDIS_SENTINELS` (cả hai hoặc không cái nào ⇒ boot fail). Production: `rediss://<user>[:<mật khẩu>]@host:port[/db]`, user ACL khác rỗng và khác `default` (D97.22, DEBT-280). Xem "Redis phiên" bên dưới |
| `SESSION_REDIS_SENTINELS` | Chế độ Sentinel (D104.8, DEBT-701): `host:port[,host:port…]`, IPv6 `[addr]:port`, không scheme/userinfo |
| `SESSION_REDIS_SENTINEL_MASTER` | Bắt buộc với `SESSION_REDIS_SENTINELS`: tên master (`[A-Za-z0-9._-]+`) |
| `SESSION_REDIS_SENTINEL_PASSWORD` | Tuỳ chọn: mật khẩu của chính sentinel (`requirepass` sentinel) |
| `SESSION_REDIS_USERNAME`, `SESSION_REDIS_PASSWORD` | User ACL trên master/replica. **Production: bắt buộc**, user khác `default` |
| `SESSION_REDIS_DB` | Tuỳ chọn, số nguyên ≥ 0, mặc định 0 |
| `SESSION_REDIS_TLS` | `true`/`false`. **Production Sentinel: bắt buộc đặt tường minh** (thiếu ⇒ boot fail). `true` ⇒ TLS tới master/replica **và** sentinel; `false` ⇒ boot kèm WARN `session Redis Sentinel without TLS: internal network only` |
| `HOST`, `PORT` | Mặc định image `0.0.0.0`, `3000` |

Các biến `SESSION_REDIS_SENTINEL_*`, `_USERNAME`, `_PASSWORD`, `_DB`, `_TLS` đặt khi không có `SESSION_REDIS_SENTINELS` ⇒ boot fail (chế độ standalone để chúng trong URL).

- **Env lỗi ⇒ container thoát mã 1** (tự kiểm `/healthz` lúc boot). Log chỉ có **tên biến** + lý do
  cố định, không bao giờ giá trị.
- **Không listen được** (cổng bận, `HOST` không có trên interface…) ⇒ thoát mã 1, log
  `fe-admin: listen failed: <mã lỗi>` (DEBT-384). Đặt `restart: on-failure`/`unless-stopped`.
- **Không bật trust proxy**: URL tuyệt đối dựng từ `APP_URL`, không từ `Host`/`X-Forwarded-*`. Path bắt đầu `//` (kể cả `/\x`, URL chuẩn hoá thành `//x`, và `/%5C…`, `/%09/…` mà h3 giải mã thành `//…` trước router) ⇒ 404, không redirect (DEBT-387/442); proxy chỉ nên nhận `Host` = host của `APP_URL`. Lớp cuối (DEBT-446): response có `Location` tuyệt đối ngoài origin `APP_URL`/`OIDC_ISSUER` (hoặc có authority/userinfo, không parse được) ⇒ 404 + log `location guard failed … blocked an off-origin Location (status N)`; gặp log này nghĩa là guard `//` đã hồi quy (thường sau nâng h3/srvx/router-core).
- **Chỉ 1 replica** cho tới khi xong DEBT-278.
- **Rate limit `/auth/login` ở proxy** (DEBT-284).
- Sau proxy TLS, trình duyệt không gửi `Sec-Fetch-Site` có thể bị CSRF check chặn nhầm (DEBT-376).

**Redis phiên (D97.22–D97.23, DEBT-280)**:
- **Mặc định khuyến nghị: Redis riêng cho fe-admin** (instance standalone nhỏ, TLS, user ACL riêng). Mất
  phiên fe-admin chỉ buộc admin đăng nhập lại.
- Dùng chung Sentinel IdP (§10) thì đặt `SESSION_REDIS_SENTINELS` + `SESSION_REDIS_SENTINEL_MASTER`
  (cùng danh sách/tên master với IdP), **không** trỏ `SESSION_REDIS_URL` thẳng vào master (failover ⇒ 503
  tới khi sửa env). Trong lúc failover lệnh reject sau ≤ 1 s ⇒ trang 503 theo request, `/healthz` vẫn 200;
  không có fallback bộ nhớ (D104.10). Failover thật với client fe-admin **chưa chạy** (D104.12 không
  duyệt): kiểm một lần trên môi trường thật trước khi dựa vào nó.
  - User ACL `fea` (dưới) là **bắt buộc**. `ACL SETUSER` **không replicate**: chạy trên **từng node**
    (master + mọi replica, để sau failover replica lên master vẫn có user) hoặc dùng `aclfile` chung; chạy
    bộ `ACL DRYRUN` dưới đây **trên từng node**.
  - `SESSION_REDIS_TLS=true`: chứng chỉ của master/replica **và** sentinel phải có SAN khớp đúng
    hostname/IP mà sentinel công bố (`announce-hostnames`/`replica-announce-ip`), vì ioredis kết nối theo
    địa chỉ sentinel trả về. Không bao giờ tắt kiểm chứng chỉ; CA riêng ⇒ `NODE_EXTRA_CA_CERTS`.
  - `SESSION_REDIS_TLS=false` (như Sentinel IdP hiện nay, §10) chỉ trong mạng `internal`; mật khẩu ACL đi
    plaintext như IdP.
- Chỉ dùng chung instance Redis IdP khi có user ACL hạn chế ở dưới (user `default` ⇒ boot fail).
- Standalone: ioredis tự bật TLS với `rediss://`. CA riêng ⇒ `NODE_EXTRA_CA_CERTS=/đường/dẫn/ca.pem` (mount read-only).
- User ACL (thay `…` bằng mật khẩu từ secret store; `+info` cho ready check của ioredis, `+select` khi URL có `/db`):

```
ACL SETUSER fea on >… resetkeys ~fea:* resetchannels -@all +get +set +del +pexpire +getdel +ping +info +select
```

- Kiểm trước khi bật fe-admin, **dán kết quả vào ticket deploy**:
  - `ACL DRYRUN fea GET fea:x` ⇒ `OK`;
  - `ACL DRYRUN fea GET sess:x` ⇒ bị từ chối (không có quyền key);
  - `ACL DRYRUN fea KEYS *` ⇒ bị từ chối (không có quyền lệnh);
  - `ACL DRYRUN fea INFO` ⇒ `OK` (thiếu ⇒ ioredis không ready, mọi login 503 trong khi `/healthz` vẫn 200);
  - sau khi bật: đăng nhập console thật một lần (DEBT-705).
- CI smoke (`fe-admin-image`, check 12b) chỉ kiểm `redis://` bị từ chối lúc boot; **không** dựng Redis ACL/TLS
  trong CI, ACL chỉ kiểm bằng `ACL DRYRUN` ở trên (DEBT-702).

**Healthcheck**: `GET|HEAD /healthz` ⇒ `200 ok`, `no-store`. Đây là **liveness**, không phải readiness:
không chạm Redis/IdP (Redis/IdP chết ⇒ 503 theo từng request, `/healthz` vẫn 200). `/ready` ⇒ DEBT-378.
Image có `HEALTHCHECK` (30 s, timeout 3 s, start 15 s, 3 lần).

**Header**:
- Mọi response của app (trang, `/auth/*`, `/_serverFn`, 404, 413, 500, 503): CSP nonce, `nosniff`,
  XFO `DENY`, HSTS (khi `APP_URL` https), mặc định `cache-control: no-store`.
- `/assets/*` (tên có hash, phục vụ từ `dist/client`): `nosniff` + `cache-control: public, max-age=31536000, immutable`.
  Asset không tồn tại ⇒ 404 có header của app.
- Body: mọi method ≠ GET/HEAD/OPTIONS bị giới hạn 64 KiB theo `Content-Length` (sai ⇒ 400, quá ⇒ 413,
  không có mà vẫn có body/chunked ⇒ 411), trước khi router đọc body (DEBT-370).

**Dừng**: `docker stop` gửi SIGTERM ⇒ srvx đóng graceful tối đa 5 s (`SERVER_SHUTDOWN_TIMEOUT`) rồi
thoát mã 0. Để `stop -t` ≥ 10 s.

**Cập nhật base image** (2 dòng `FROM node:<version>-bookworm-slim@sha256:<digest> AS build|runtime` literal
trong `fe-admin/Dockerfile` và `be/Dockerfile`, ghim theo digest — không dùng `ARG` trong `FROM` vì Dependabot
không đọc, dependabot-core#2057):
1. Chọn bản Node phát hành ≥ 14 ngày, trùng `.nvmrc` + `.node-version` + `engines` (đổi cùng lúc, DEBT-379).
2. `docker buildx imagetools inspect node:<version>-bookworm-slim` ⇒ lấy `Digest` (index digest).
3. Sửa cả 2 dòng `FROM` của **cả hai** Dockerfile; không dùng tag trần.
4. Build + `docker-smoke.sh` xanh trước khi merge.

**Dependabot** (`.github/dependabot.yml`, run 72, DEBT-466): hằng tuần, `cooldown.default-days: 14` (version
update chờ 14 ngày như quy tắc ghim tay), nhóm minor/patch cho npm và github-actions, nhóm `node-image` (be +
fe-admin một PR), bỏ qua Node major. Giới hạn:
- `docker`: Dependabot **không có security update** ⇒ CVE Node/Debian khẩn = bump tay theo ngoại lệ bảo mật.
- `npm`: dependency graph **có** thấy phụ thuộc npm (alert #40 picomatch, PR security #2 nhóm `npm_and_yarn` —
  run 96 sửa nhận định cũ của DEBT-500, DEBT-585), nhưng cổng bảo mật chính vẫn là CI `pnpm audit
  --audit-level high` fail-closed. `ignore` trong `dependabot.yml` (typescript ≥ 7, TanStack Start ≥ 1.169,
  router > 1.170.41 — DEBT-694/695) có thể chặn cả PR security của dải đó ⇒ không dựa vào Dependabot cho các gói
  này; gỡ `ignore` cùng lúc đóng DEBT-694/695 (DEBT-699).
- **Ngoại lệ bảo mật cho bản < 14 ngày** (`minimumReleaseAge: 20160` trong `pnpm-workspace.yaml`, D96.5): chỉ khi
  advisory high/critical mà bản vá chỉ có ở bản mới. Thêm đúng `<gói>@<phiên bản>` vào
  `minimumReleaseAgeExclude` kèm comment GHSA + số quyết định D + ngày hết hạn (ngày bản đó đủ 14 ngày), ghi vào
  ticket, rồi xoá entry sau ngày hết hạn ở lần bump kế tiếp (tiền lệ zod run 51, run 83, DEBT-697/698).
- `github-actions`: security update chạy được, không bị cooldown.
- PR đổi tag `node` **phải sửa tay cùng PR** `.nvmrc`/`.node-version`/`engines` (Dependabot không làm, DEBT-502).
- Bật "Dependabot alerts / security updates" trong Settings repo là việc người dùng khi push; hiệu lực kiểm ở
  Insights → Dependency graph → Dependabot.

## 8. Vault Transit KeyProvider (production, run 53)

Production **bắt buộc** `KEY_PROVIDER=vault` (`local` bị từ chối lúc boot). Private key RSA nằm trong
Vault Transit, `exportable=false`; app chỉ gửi dữ liệu cần ký (RS256 = `sha2-256` + `pkcs1v15`) và tự
verify chữ ký trước khi trả token.

**Chuẩn bị Vault** (ops, một lần; `<mount>`/`<key>` khớp env bên dưới):

```bash
vault secrets enable -path=<mount> transit
vault write -f <mount>/keys/<key> type=rsa-2048 exportable=false allow_plaintext_backup=false
# KHÔNG đặt auto_rotate_period: rotate phải đi qua POST /admin/keys/rotate để có audit.
# ví dụ mount=transit, key=idp-signer (đổi theo VAULT_TRANSIT_MOUNT / VAULT_TRANSIT_KEY):
sed -e 's#<mount>#transit#g' -e 's#<key>#idp-signer#g' ops/vault/idp-signer.hcl > /tmp/idp-signer.hcl
vault policy write idp-signer /tmp/idp-signer.hcl
```

- Policy `ops/vault/idp-signer.hcl`: chỉ `sign`/`read`/`rotate` của **một** key, `config` chỉ nhận
  `min_decryption_version`/`min_encryption_version`, `trim` chỉ nhận `min_available_version`. Không cấp
  `export`, `backup`, `delete`, key khác.
- Token app: **Vault Agent** auto-auth (AppRole hoặc Kubernetes) với `sink "file"` ⇒ đường dẫn này là
  `VAULT_TOKEN_FILE`. File quyền `0400`, owner là uid chạy app (1000). App đọc file lúc boot và đọc lại
  một lần khi Vault trả 403 (Agent đã renew). **Không** có biến `VAULT_TOKEN`.
- TLS: `VAULT_ADDR` phải `https://` ở production (zod chặn). CA riêng ⇒ `NODE_EXTRA_CA_CERTS=/path/ca.pem`.
  Không dùng cờ tắt xác thực TLS.

**Env**

| Biến | Bắt buộc | Ghi chú |
|---|---|---|
| `KEY_PROVIDER` | có | `vault` (production), `local` chỉ dev/test |
| `VAULT_ADDR` | khi `vault` | URL, `https:` ở production |
| `VAULT_TOKEN_FILE` | khi `vault` | Sink của Vault Agent |
| `VAULT_TRANSIT_MOUNT` | không | Mặc định `transit`; `^[a-z0-9][a-z0-9_-]*(/[a-z0-9_-]+)*$` |
| `VAULT_TRANSIT_KEY` | khi `vault` | `^[A-Za-z0-9_-]+$` |
| `VAULT_TIMEOUT_MS` | không | Mặc định 2000, tối đa 10000; `sign`/đọc key retry 1 lần (mạng/timeout/5xx) |
| `KEY_LOCAL_DIR` | khi `local` | Không dùng với `vault` |
| `KEY_PREPUBLISH_SEC` | không | Pre-publish của rotate normal (run 86, DEBT-393): `0..86400`, trống ⇒ `3600`; production **≥ 600** (runbook-ops §1) |

**Boot từ chối** (app không khởi động, log chỉ tên lỗi, không token/đường dẫn): token file thiếu/rỗng,
key không tồn tại (404) hoặc không có quyền (403), key không phải `rsa-2048/3072/4096`, `exportable` hoặc
`allow_plaintext_backup` = true, `supports_signing` ≠ true, metadata Vault không đúng dạng.

**Hành vi chạy**
- `kid` = RFC 7638 thumbprint của public key (không phải số version).
- Metadata key (JWKS) cache **30 s** trong mỗi instance. Emergency rotate ở instance A: A ngừng chấp nhận
  key cũ ngay; instance khác ≤ 30 s. Vault từ chối ký bằng version cũ ngay với **mọi** instance (instance
  cache cũ tự refresh rồi ký lại bằng key mới). RP ngoài theo cache JWKS của họ (DEBT-157).
- Token mang `kid` lạ (instance khác vừa rotate) ⇒ refresh metadata tối đa 1 lần / 5 s.
- Rotate normal (run 86, pre-publish): version mới `pending` trong JWKS, ký từ `creation_time(mới) + KEY_PREPUBLISH_SEC`;
  version cũ ký tới đó, rồi còn trong JWKS tới `activatesAt(mới) + ACCESS_TOKEN_TTL + 30 s`. Rotate normal khi còn
  `pending` ⇒ `409 conflict` (audit `rotation_pending`).
- **Vault down**: không cấp được token (`/token` 5xx, không phát token chưa ký). Verify (`/userinfo`,
  `/introspect`, admin API) chạy bằng cache tới khi hết hạn (≤ 30 s); sau đó trả **503
  `temporarily_unavailable` + `Retry-After: 5`** (run 53c, DEBT-394): vẫn fail-closed nhưng RS/RP phân biệt
  được sự cố với token sai (`/introspect` không có `active`; token hỏng định dạng vẫn 401/`active:false`).
  Logout bỏ qua `id_token_hint` (về trang mặc định) — chỉ là chọn redirect, không cấp quyền. `/ready`
  không kiểm Vault (DEBT-390).
- Backup/HA/unseal của Vault là trách nhiệm hạ tầng (DEBT-391): mất storage Vault = mất key ký.

**Kiểm sau deploy**: `curl -sS $IDP/jwks.json` có 1 key `kid` dạng 43 ký tự base64url;
`vault read <mount>/keys/<key>` ⇒ `exportable false`, `allow_plaintext_backup false`.

**Test**: `pnpm -C be test:vault` (cần `VAULT_TEST_ADDR` + `VAULT_TEST_ROOT_TOKEN` của một Vault dev tạm;
thiếu ⇒ fail kèm lệnh `docker run`, không skip). CI chạy trong job `int`.

## 9. IdP backend (BE) — image & deploy (run 53b)

Image Node một process (`node dist/main.js`, NestJS + Fastify), đặt **sau reverse proxy TLS**. Base
`node:22.x-bookworm-slim` ghim digest (glibc, vì `@node-rs/argon2` dùng bản gnu — **không** đổi sang
alpine). Không chứa `.env`, PEM/key, `be/keys`, `src/`, test, source map, `*.d.ts` hay devDependencies;
chạy user `1000:1000`, file app thuộc root, rootfs read-only được (`--read-only --tmpfs /tmp`).

**Build** (context = gốc repo; ignore = `be/Dockerfile.dockerignore`, allowlist, loại `**/.env*`,
`**/*.pem|key|p12|pfx`, `**/.npmrc`, `be/keys/`):

```bash
docker build -f be/Dockerfile --target build -t <registry>/veyrigate-be:<version>-build .   # chỉ để quét
docker build -f be/Dockerfile -t <registry>/veyrigate-be:<version> .
bash be/scripts/docker-smoke.sh <registry>/veyrigate-be:<version> <registry>/veyrigate-be:<version>-build
```

**Build context fail-closed (DEBT-398)**: bước đầu stage `build` quét context qua bind mount (không tạo
layer) và **dừng build** nếu thấy `.env*`, `*.pem|key|p12|pfx`, `.npmrc`, `be/keys/`, `**/.keys/` (in tên
file, không in nội dung) ⇒ sửa `.dockerignore`, không xoá bước guard. Cần **BuildKit** (`RUN --mount`;
mặc định của `docker build` từ Docker 23). **Cấm** `--cache-to …,mode=max` ra registry hay bất cứ đâu
ngoài máy build (cache `max` chứa layer trung gian của stage `build`); nếu cần cache từ xa chỉ dùng
`mode=min` hoặc không export cache.

Smoke (như CI `be-image`, 11 check) dựng mạng `vg-b73b-net` + Mongo/Redis/Vault dev (TLS) tạm, rồi
kiểm: non-root, `HEALTHCHECK` healthy, `/health` + `/ready` 200, `/jwks.json` đúng key Vault Transit,
không `.env`/key trong image (cả build stage), Redis chết ⇒ `/health` 200 + `/ready` 503, `docker stop`
**khi Redis vẫn chết** ⇒ thoát 0 trong < 10 s (DEBT-397), thiếu biến ⇒ thoát ≠ 0 (chỉ nêu tên), `KEY_PROVIDER=local` ⇒ thoát ≠ 0, log không có secret.
Không push, không đăng nhập registry.

**Env** (chỉ từ môi trường process; image đặt sẵn `NODE_ENV=production`, `PORT=4000`). `main.ts` nạp
`.env` ở cwd **nếu có** ⇒ không bao giờ mount/ghi file `/app/.env` (image không có, rootfs read-only).

| Nhóm | Biến | Ghi chú |
|---|---|---|
| Bắt buộc | `ISSUER` | URL công khai `https://…` (khớp proxy) |
| Bắt buộc | `MONGO_URI` + **một trong** `REDIS_SENTINELS` (+ `REDIS_SENTINEL_MASTER`, production, §10) / `REDIS_URL` (standalone) | Từ secret store (chứa mật khẩu); Redis `noeviction` (§3) |
| Bắt buộc | `ACCESS_TOKEN_TTL`, `REFRESH_TOKEN_TTL`, `SESSION_IDLE_TTL`, `SESSION_ABSOLUTE_TTL` | Giây (Q6) |
| Bắt buộc | `SMTP_URL`, `ADMIN_SEED_EMAIL`, `CSRF_SECRET`, `RATE_LIMIT_WINDOW`, `RATE_LIMIT_MAX` | `CSRF_SECRET` ngẫu nhiên dài, từ secret store |
| Key ký | `KEY_PROVIDER=vault`, `VAULT_ADDR` (`https:`), `VAULT_TOKEN_FILE`, `VAULT_TRANSIT_KEY` (+ `VAULT_TRANSIT_MOUNT`, `VAULT_TIMEOUT_MS`, `KEY_PREPUBLISH_SEC` ≥ 600) | Xem §8. `local` bị từ chối ở production |
| TLS Vault | `NODE_EXTRA_CA_CERTS=/path/ca.pem` | Chỉ khi Vault dùng CA riêng; file CA mount read-only |
| Tuỳ chọn | `TRUST_PROXY` (§5), `METRICS_TOKEN` (≥ 32, không publish `/metrics` ra ngoài), `GOOGLE_*`/`GITHUB_*` (theo cặp), `CONSENT_*`, `CLIENT_*` | |

- **Env lỗi ⇒ thoát mã 1** trước khi listen; log chỉ có **tên biến** + lý do, không giá trị.
- URL hỏng (percent-encoding sai) / param > 100 ký tự ⇒ 400/414 JSON cố định `{"error":"invalid_request"}`, có header bảo mật + `no-store`, metric `route="__unmatched"`, không log lỗi (DEBT-239).
- `NODE_ENV=production` tắt `autoIndex` ⇒ chạy `db:sync-indexes` (§1) **trước** khi chuyển traffic
  (image có `dist/database/mongo/sync-indexes.js`:
  `docker run --rm <env…> <image> node dist/database/mongo/sync-indexes.js`).

**Token Vault (Vault Agent sidecar)**: Agent auto-auth (AppRole/Kubernetes) ghi `sink "file"` vào một
volume dùng chung (tmpfs/`emptyDir` medium Memory), app mount **read-only** cùng volume và đặt
`VAULT_TOKEN_FILE` = đường dẫn sink. File `0400`/`0440`, đọc được bởi uid 1000. App đọc file lúc boot
(thiếu/rỗng ⇒ không boot) và đọc lại một lần khi Vault trả 403 (Agent đã renew). **Không** truyền token
qua biến môi trường hay `docker run -e`. App phải khởi động **sau** khi Agent ghi sink lần đầu
(`depends_on` healthy / init container), nếu không app thoát 1 và được restart.

**Healthcheck**
- Image có `HEALTHCHECK` (30 s, timeout 3 s, start 20 s, 3 lần) gọi `GET /health` = **liveness**: chỉ cần
  process trả lời, không chạm Mongo/Redis/Vault.
- `GET /ready` = **readiness**: 200 khi Mongo + Redis ping được, 503 `{status:'error',mongo,redis}` khi
  không. Dùng cho LB/`readinessProbe` (rút instance khỏi pool), **không** dùng cho restart: Redis/Mongo
  chết thì mọi container cùng fail, restart không giúp gì. `/ready` không kiểm Vault (DEBT-390).

**Dừng**: `docker stop` gửi SIGTERM ⇒ Nest đóng HTTP, Mongo, Redis rồi thoát mã 0. Để `stop -t` ≥ 15 s.
Redis: `QUIT` chỉ khi đang kết nối, tối đa 1 s, rồi luôn `disconnect()` ⇒ Redis **đang chết** vẫn thoát 0
trong vài giây (run 53c, DEBT-397; smoke check 8).

**Cập nhật base image**: như §7 (2 dòng `FROM` literal cùng digest với `fe-admin/Dockerfile`, đổi cả hai +
`.nvmrc` + `.node-version` + `engines` cùng lúc, bản ≥ 14 ngày, DEBT-379; Dependabot nhóm `node-image`). Image phụ trợ của smoke (Mongo/Redis/Vault) ghim digest
trong `be/scripts/docker-smoke.sh`.

## 10. Redis Sentinel (production, run 53c)

Plan §6.2: production chạy **Redis Sentinel** (self-host, Q5). **Không hỗ trợ Redis Cluster** (Lua/MULTI
nhiều key khác slot — DEBT-013/073 đóng dạng N/A). Mẫu topology: `ops/compose/prod.example.yml` (1 master
+ 2 replica + 3 sentinel quorum 2, `noeviction`, `min-replicas-to-write 1`, Vault Agent sidecar, không
publish `/metrics`, mọi service `user:` không root) — **chỉ là file mẫu, không chạy nguyên trạng**.

**Đã smoke run 72 (DEBT-405)** bằng `docker run` cùng cờ (`--read-only --cap-drop ALL --security-opt
no-new-privileges:true --user …`, tmpfs, secret bind `:ro`, network `--internal`), không `compose up`: PID 1
của redis master/2 replica/3 sentinel (999:999) và vault-agent (100:1000) đều Uid ≠ 0, `CapEff 0`,
`NoNewPrivs 1`; `connected_slaves:2`, replica ghi ⇒ `READONLY`; `SENTINEL ckquorum idp` 3 sentinel; stop
master ⇒ failover ~6 s, master cũ quay lại làm replica; vault-agent ghi sink `0440 100:1000`, app uid 1000
đọc được, uid khác bị từ chối; Vault không tới được ⇒ không token ⇒ `be` không khởi động (fail-closed).

Lưu ý khi deploy:
- **Quyền file host** (compose `secrets:` không Swarm và bind mount giữ owner/mode host; Docker Desktop hiện
  `0777 root` nên phải kiểm trên host Linux): `chmod 0700 secrets`; `chown 999:999` + `chmod 0400`
  `secrets/redis_auth.conf`, `secrets/redis_password`, `secrets/sentinel_password`; `chown 100:1000` +
  `chmod 0400` `secrets/approle/role_id`, `secrets/approle/secret_id` (**không** 0440: gid 1000 là nhóm app);
  **thư mục** `secrets/approle` (bind mount `/vault/approle`) `chown 100:1000` + `chmod 0500` — tạo dưới
  `umask 077` (`0700 <operator>`) ⇒ uid 100 không vào được ⇒ agent không có token ⇒ `be` không khởi động.
- **`CONFIG REWRITE failed: Read-only file system`** sau failover là chủ ý (rootfs + config ro): vai trò mới
  chỉ ở RAM, node khởi động lại về vai trò command line rồi Sentinel cấu hình lại; master cũ đứng một mình
  trả `NOREPLICAS` (`min-replicas-to-write 1`), không ghi lệch.
- **Kiểm uid image**: trên containerd image store `docker image inspect <repo>@sha256:<index>` trả config
  rỗng ⇒ dùng `docker create` + `docker inspect` container, hoặc `docker run --rm --entrypoint id <image>`.

Lặp lại smoke (không script): bản sao `prod.example.yml` + secret giả ⇒ `docker compose config`; tạo network
`--internal` tên riêng; `docker run` từng dịch vụ cùng cờ + `--network-alias` = hostname; kiểm
`/proc/1/status` (Uid/CapEff/NoNewPrivs), `redis-cli INFO replication`, `SENTINEL ckquorum idp`; stop master
⇒ `SENTINEL get-master-addr-by-name idp` đổi; dọn đúng tên container/volume/network (không prune).

**Đánh đổi `min-replicas-to-write`**: `1` ⇒ không replica nào đồng bộ thì Redis trả `NOREPLICAS` và app trả
**500 `server_error` không `Retry-After`** ở thao tác ghi (login, `/token`, logout) — fail-closed nhưng dừng
ghi. Vì vậy mẫu dùng **2 replica** (1 replica chết vẫn ghi). `0` ⇒ vẫn ghi khi mất replica nhưng ghi đã xác
nhận (phiên, code, tombstone `sess_end:*`) có thể mất khi failover (replication bất đồng bộ) — mẫu không chọn.

**Secret**: `env_file:` chỉ giữ secret ngoài file compose/git; biến vẫn nằm trong `Config.Env` ⇒ ai có quyền
docker (= root host) đọc được qua `docker inspect`. Bí mật nên lấy qua secret file / Vault Agent; hiện app chỉ
đọc từ file với `VAULT_TOKEN_FILE` (`*_FILE` cho secret khác: chưa hỗ trợ, X6).

**Env** (đặt **một** chế độ; có cả `REDIS_URL` và `REDIS_SENTINELS` ⇒ app không boot, log nêu tên biến):

| Biến | Ghi chú |
|---|---|
| `REDIS_SENTINELS` | `host:port[,host:port…]` (IPv6: `[addr]:port`), ≥ 1; nên ≥ 3 |
| `REDIS_SENTINEL_MASTER` | Tên master group (`sentinel monitor <tên> …`), bắt buộc với `REDIS_SENTINELS` |
| `REDIS_SENTINEL_PASSWORD` | Tuỳ chọn — `requirepass` của sentinel |
| `REDIS_USERNAME` / `REDIS_PASSWORD` / `REDIS_DB` | Tuỳ chọn (db mặc định 0); **chỉ** dùng với Sentinel — standalone đặt trong `REDIS_URL` (đặt kèm `REDIS_URL` ⇒ không boot) |
| `REDIS_URL` | Standalone (dev/test). Production + `REDIS_URL` vẫn boot nhưng log WARN "no failover" |

Client giữ nguyên giới hạn fail-fast cho cả hai chế độ (`REDIS_COMMAND_TIMEOUT_MS`, `maxRetriesPerRequest 1`,
retry ≤ 2 s) và hỏi sentinel master hiện tại mỗi lần (re)connect. Hostname sentinel/master phải resolve được
từ container app (`sentinel announce-hostnames yes` + tên DNS ổn định). Không TLS tới Redis/Sentinel ⇒ chỉ
mạng nội bộ (`internal: true`).

**Redis không trả lời (chết, failover, mạng)** — kill test `be/test/redis-down.int-spec.ts`:
- Mọi endpoint cần state (`/authorize`, `POST /login`, `/authorize/consent`, `/token` code + refresh,
  `/userinfo`, `/introspect`, `POST /logout`) ⇒ **503 `temporarily_unavailable`** +
  `Retry-After: 5` + `Cache-Control: no-store` (HTML với trang UI, JSON với OAuth). Không `Set-Cookie`
  phiên, không token, `/introspect` không có `active`. Không có fallback memory/fail-open.
- Chỉ lỗi ioredis đã quan sát (`MaxRetriesPerRequestError`, `Command timed out`) thành 503; lỗi lạ vẫn 500
  (fail-closed). Metric `sso_token_endpoint_errors_total{error="temporarily_unavailable"}` tăng; HTTP 5xx
  alert vẫn bắt.
- Redis chết hẳn (kill test): request thất bại không tiêu code/RT/phiên ⇒ Redis về, cùng phiên/code/RT dùng
  tiếp (không reuse detection). Nhưng `Command timed out` không bảo đảm lệnh chưa chạy (Redis chậm/failover giữa
  request có thể đã consume code rồi mới timeout) ⇒ thử lại `/token` có thể nhận `invalid_grant` ⇒ RP bắt đầu
  lại luồng.
- `/health` 200, `/ready` 503 `redis:"down"` ⇒ LB rút instance; **không** restart container.
- Failover thật (test `test:sentinel`): dừng master ⇒ lệnh bị từ chối nhanh (≤ ~1 s, 503) trong lúc chuyển,
  ghi được trên master mới sau ~5 s (down-after 1 s ở test; production đặt theo mạng, vd 5 s).

**Test**: `bash be/scripts/sentinel-test-env.sh up && pnpm -C be test:sentinel; bash be/scripts/sentinel-test-env.sh down`
(container `vg-b73c-redis-a`@16390, `vg-b73c-redis-b`@16391, `vg-b73c-sentinel`@26390, mạng `vg-b73c-net`;
thiếu ⇒ fail kèm lệnh, không skip; chạy `up` lại trước mỗi lần test vì test failover đổi master).

## 11. Cookie phiên `__Host-` (DEBT-008, run 73) — đăng nhập lại 1 lần sau deploy

Khi `SESSION_COOKIE_SECURE=true` (bắt buộc ở production), tên cookie là `__Host-idp_session` và
`__Host-idp_csrf` (`Secure; HttpOnly; SameSite=Lax; Path=/`, **không** `Domain`). Ở dev/E2E http
(`SESSION_COOKIE_SECURE=false`) tên vẫn là `idp_session`/`idp_csrf`. Không có env mới, tên suy ra từ cờ này.

- **Cắt cứng**: BE không đọc tên cũ `idp_session` khi `Secure`, và cũng không chủ động xoá cookie cũ.
  ⇒ **sau lần deploy đầu tiên có run 73, mọi người dùng phải đăng nhập lại 1 lần**. Cookie cũ bị bỏ
  qua rồi hết hạn theo Max-Age; session Redis cũ hết theo idle TTL (không tombstone). Báo trước
  cho người dùng/RP.
- **Federation (DEBT-505, run 74)**: khi `Secure`, cookie `idp_fed`/`idp_link` thành `__Host-idp_fed`/
  `__Host-idp_link` với `Path=/` (trước là `Path=/auth/`). Leg Google/GitHub đang dở lúc deploy
  (≤ 10 phút TTL) về callback/link không thấy cookie mới ⇒ trang lỗi cố định `invalid_state` 400;
  người dùng bấm lại "Sign in with …" là xong. Không cần thao tác vận hành.
- **Cookie `idp_authz` (DEBT-413, run 81)**: login đang dở lúc deploy (context ≤ 10 phút, không có `bindingHash`) ⇒ sau khi đăng nhập thấy "Request expired"; người dùng bắt đầu lại từ RP. Không cần thao tác vận hành.
- Dev chạy http phải giữ `SESSION_COOKIE_SECURE=false`. Nếu để `true` trên `http://`, WebKit lưu cookie
  nhưng không gửi ⇒ không đăng nhập được.
- Reverse proxy/CDN không được viết lại `Set-Cookie` (thêm `Domain`, đổi `Path`): trình duyệt sẽ từ
  chối cookie `__Host-` ⇒ không ai đăng nhập được.
- Ma trận trình duyệt (X3): `pnpm -C e2e e2e:x3` (cần `openssl`, cổng 4100/5273/5274/8443 trống,
  không chạy cùng lúc `pnpm -C e2e e2e`). Chi tiết ở `e2e/README.md`; bảng kết quả ở spec §9.6.

## 12. Trước deploy run 75 — `Resource.scopes` được thực thi (DEBT-321/512)

Từ run 75, scope cấp được = `Client.scopes` ∩ (OIDC ∪ `Resource.scopes`) (OIDC = `openid profile email
offline_access`, chỉ so với client). Hệ quả sau deploy: `/authorize` xin scope ngoài giao ⇒ `invalid_scope`;
code đang chờ đổi mang scope ngoài giao ⇒ `invalid_grant`; refresh **thu hẹp** family về giao hiện hành
(lưu vào RT kế nhiệm), hoặc `invalid_grant` + revoke khi (i) giao rỗng, (ii) mất hết scope ngoài OIDC,
(iii) `offline_access` không còn trong `Client.scopes`. Seed chỉ `$setOnInsert`, nên DB đã sửa tay qua UI
có thể lệch. **Chạy 3 truy vấn chỉ đọc dưới đây trên DB production TRƯỚC deploy** (thay `ISSUER`; các
truy vấn chỉ `find`/`aggregate` không `$out`/`$merge`, không ghi gì):

```js
// mongosh "mongodb://<hosts>/<DB>?replicaSet=rs0&authSource=admin" -u <user> --quiet --file run75-check.js
const ISSUER = 'https://id.example.com'; // = env ISSUER của BE
const OIDC = ['openid', 'profile', 'email', 'offline_access'];
const ADMIN = new URL('/admin/', ISSUER).href;

// q1: resource `admin` phải có cả admin.read và admin.write (thiếu ⇒ fe-admin bị khoá sau deploy).
const admin = db.resources.find({ identifier: ADMIN }, { _id: 0, resourceId: 1, scopes: 1 }).toArray();
printjson({ q1: admin, ok: admin.length > 0 && admin.every((r) => ['admin.read', 'admin.write'].every((s) => (r.scopes || []).includes(s))) });

// q2: theo TỪNG cặp client/resource (DEBT-516): scope ngoài OIDC của client mà resource đó không liệt kê
// ⇒ `/authorize?resource=<resource>&scope=<scope>` sẽ bị invalid_scope. Không gộp scope các resource: scope
// chỉ có ở A vẫn hỏng khi xin cho B. Client không có resource nào (hoặc resourceId không tồn tại) không có
// cặp nào nên không được liệt kê (không thu hẹp gì; resource lạ đã là invalid_target từ trước).
printjson({ q2: db.clients.aggregate([
  { $lookup: { from: 'resources', localField: 'allowedResources', foreignField: 'resourceId', as: 'res' } },
  { $unwind: '$res' },
  { $project: { _id: 0, clientId: 1, resource: '$res.identifier', lost: { $setDifference: [{ $ifNull: ['$scopes', []] },
      { $setUnion: [OIDC, { $ifNull: ['$res.scopes', []] }] }] } } },
  { $match: { 'lost.0': { $exists: true } } },
]).toArray() });

// q3: RT đang active có scope ngoài giao hiện hành, chia "sẽ thu hẹp" / "sẽ bị revoke" theo (i)–(iii).
const q3 = { narrow: 0, revoke: 0, samples: [] };
db.refreshtokens.aggregate([
  { $match: { revokedAt: null, expiresAt: { $gt: new Date() } } },
  { $lookup: { from: 'clients', localField: 'clientId', foreignField: 'clientId', as: 'c' } },
  { $lookup: { from: 'resources', localField: 'resource', foreignField: 'identifier', as: 'r' } },
  { $project: { _id: 0, clientId: 1, resource: 1, scope: 1,
      clientScopes: { $ifNull: [{ $first: '$c.scopes' }, []] }, resScopes: { $ifNull: [{ $first: '$r.scopes' }, []] }, hasRes: { $gt: [{ $size: '$r' }, 0] } } },
]).forEach((t) => {
  if (!t.hasRes) return; // resource đã mất: rotate/classify xử lý như trước run 75
  const ok = new Set(t.clientScopes.filter((s) => OIDC.includes(s) || t.resScopes.includes(s)));
  const kept = t.scope.filter((s) => ok.has(s));
  if (kept.length === t.scope.length) return;
  const nonOidc = (a) => a.some((s) => !OIDC.includes(s));
  const dead = kept.length === 0 || (nonOidc(t.scope) && !nonOidc(kept)) ||
    (t.scope.includes('offline_access') && !kept.includes('offline_access'));
  q3[dead ? 'revoke' : 'narrow']++;
  if (q3.samples.length < 20) q3.samples.push({ clientId: t.clientId, resource: t.resource, dropped: t.scope.filter((s) => !ok.has(s)), dead });
});
printjson({ q3 });
```

Kỳ vọng: `q1.ok: true`, `q2: []`, `q3.narrow = q3.revoke = 0`. Nếu không:

- q1 sai ⇒ thêm `admin.read admin.write` vào resource `admin` (fe-admin trước deploy, hoặc `updateOne` có
  duyệt) **trước khi** deploy. Sau deploy, BE từ chối PATCH bỏ hai scope này (400 `invalid_request`).
- q2/q3 khác rỗng ⇒ thêm scope còn thiếu vào resource tương ứng TRƯỚC deploy, hoặc chấp nhận và báo
  trước cho RP liệt kê (RP xin scope đó sẽ nhận `invalid_scope`; người dùng có family bị revoke phải đăng
  nhập lại). Thêm lại scope sau deploy **không** khôi phục family đã thu hẹp/revoke — RP cần `/authorize` mới.
- AT đã phát trước deploy giữ scope cũ tới khi hết hạn (≤ 15').

## 13. Trước deploy run 84 — ngữ pháp email D84.1 và JWKS `no-cache` (DEBT-550/556/157)

- **Email**: từ run 84 `/register`, `/forgot`, federation tạo mới/gắn tài khoản và mailer chỉ nhận `local@domain`
  ASCII hẹp (D84.1). **Trước deploy** chạy truy vấn chỉ đọc ở [runbook-ops §10](runbook-ops.md#10-email-ngoài-ngữ-pháp-d841-trong-dữ-liệu-cũ-run-84-debt-550556)
  trên DB production và ghi `count` vào ticket deploy. `count > 0` không chặn deploy: các tài khoản đó vẫn đăng
  nhập được, nhưng sau deploy không nhận được thư đặt lại mật khẩu/xác minh và không tạo/gắn được qua federation ⇒
  xử lý từng tài khoản theo §10. Đăng ký/quên mật khẩu với địa chỉ ngoài ngữ pháp giờ trả trang `400` chung.
- **JWKS**: `/jwks.json` trả `Cache-Control: no-cache` (trước đây không có header). CDN/proxy trước IdP **không được**
  ghi đè thành TTL dài; sau deploy kiểm `curl -sI $IDP/jwks.json` qua đường public ⇒ `cache-control: no-cache`
  ([runbook-ops §1](runbook-ops.md#1-key-ký-nghi-bị-lộ--emergency-rotation) bước 5).

## 14. Lỗ hổng thành phần — thời hạn khắc phục và SBOM (run 85, DEBT-576)

Nguồn phát hiện: bước CI "Dependency audit" (mỗi push/PR), workflow `Dependency audit` (`.github/workflows/audit.yml`,
hằng ngày 02:41 UTC + chạy tay), cảnh báo Dependabot (tab Security). Thời hạn tính từ **lần phát hiện đầu tiên** ở
bất kỳ nguồn nào, theo mức của advisory (GHSA/CVSS):

| Mức | Chạy ở production (dependency prod của be/fe-admin, base image, image compose prod) | Chỉ dev/CI |
|---|---|---|
| Critical | ≤ 72 h | ≤ 7 ngày |
| High | ≤ 7 ngày | ≤ 30 ngày |
| Moderate | ≤ 30 ngày | ≤ 90 ngày |
| Low | ≤ 180 ngày hoặc lô dependency kế tiếp | ≤ 180 ngày hoặc lô dependency kế tiếp |

"Chạy ở production" xác định bằng SBOM `--prod` (dưới) hoặc `pnpm why -r <gói>`: gói chỉ tới qua devDependencies
(jest, eslint, playwright…) thuộc cột "Chỉ dev/CI".

- **Có bản vá**: nâng gói (hoặc thêm `overrides` theo khoảng phiên bản như run 83) trong thời hạn. Bản vá bảo mật
  được bỏ qua cooldown 14 ngày; ghi ngoại lệ (GHSA, ngày phát hành) trong comment `pnpm-workspace.yaml`.
- **Không có bản vá**: thêm GHSA vào `auditConfig.ignoreGhsas` của `pnpm-workspace.yaml`, kèm comment ghi lý do, khả
  năng chạm tới (đường đi `pnpm why -r`, input có do kẻ tấn công kiểm soát không) và hạn xem lại ≤ 90 ngày; người dùng
  dismiss cảnh báo Dependabot tương ứng ("Risk is tolerable") với cùng lý do. Hết hạn xem lại ⇒ đánh giá lại hoặc thay gói.
- **Cập nhật thường** (không có advisory): PR Dependabot hằng tuần; merge trong ≤ 30 ngày sau cooldown 14 ngày; nâng
  major theo kế hoạch (đọc release note, ghi vào log run).
- **GitHub Actions**: mọi `uses:` pin theo commit đã peel kèm `# vX.Y.Z` (kiểm:
  `grep -hE '^\s*-?\s*uses:' .github/workflows/*.yml | grep -vE '@[0-9a-f]{40} # v[0-9]+\.[0-9]+\.[0-9]+$'` phải rỗng).
  Đổi phiên bản ⇒ đọc SHA bằng `git ls-remote https://github.com/<repo>.git "refs/tags/<tag>" "refs/tags/<tag>^{}"`
  (có dòng `^{}` thì dùng SHA dòng đó).

### SBOM

CycloneDX 1.7, mỗi gói deploy một file, chỉ dependency production, sinh từ lockfile bằng `pnpm sbom` (có sẵn trong
pnpm, không thêm dependency, không cần `pnpm i`):

- Lấy từ CI: job `sbom` của workflow `CI` trên mỗi push vào `develop`/`main`, artifact `sbom` (giữ 90 ngày) gồm
  `sbom-be.cdx.json`, `sbom-fe-admin.cdx.json`. Lưu bản của commit được deploy vào ticket deploy.
- Chạy tay ở thư mục gốc repo (đúng commit deploy):

```bash
pnpm --filter @sso-idp/be sbom --sbom-format cyclonedx --sbom-type application --prod --lockfile-only --out sbom-be.cdx.json
pnpm --filter @sso-idp/fe-admin sbom --sbom-format cyclonedx --sbom-type application --prod --lockfile-only --out sbom-fe-admin.cdx.json
```

SBOM không gồm base image Docker (`node:*`, image compose prod) — Dependabot cũng không cảnh báo cho docker; quét image
theo DEBT-591. Chưa ký/attest SBOM (DEBT-592).

## 15. Sau deploy run 87 — dọn field user cũ `failedLoginCount`/`lockTransitionNonce` (DEBT-589)

Từ run 87 schema `User` không còn `failedLoginCount` (bộ đếm đã ngừng tăng từ run 85) và `lockTransitionNonce`; không
code nào đọc/ghi chúng nữa, unlock chỉ ghi audit khi user thật sự đang khoá (`lockedUntil`). Field còn sót trong doc cũ
vô hại (mongoose strict không đọc, view admin không lộ) ⇒ dọn **một lần sau deploy**, không cần dừng app. Khoá tạm cũ
(`lockedUntil` tương lai nhưng ≠ sentinel admin) vẫn chặn login tới khi hết hạn (≤ 15', run 85), rồi bị login thành công
gỡ như cũ; khối dưới chỉ dọn bản **đã hết hạn**. Không bao giờ đụng sentinel admin `9999-12-31T23:59:59.999Z`.

mongosh tới production bằng URI không credential + `-u <user>` (mật khẩu từ secret store, nhập ở prompt — DEBT-258), mọi lệnh qua `d`; người chứng kiến đọc to dòng `DB:`. Dán từng khối:

```js
// (i) dry-run — chỉ đếm, ghi số vào ticket deploy
const d = db.getSiblingDB('<db_production>'); print('DB:', d.getName());
if (!db.adminCommand({ listDatabases: 1, nameOnly: true }).databases.some((x) => x.name === d.getName())) throw new Error('DB không tồn tại: ' + d.getName());
const LEGACY = { $or: [{ failedLoginCount: { $exists: true } }, { lockTransitionNonce: { $exists: true } }] };
const EXPIRED = { lockedUntil: { $lt: new Date(), $ne: ISODate('9999-12-31T23:59:59.999Z') } };
print('legacy fields:', d.users.countDocuments(LEGACY), 'expired temporary locks:', d.users.countDocuments(EXPIRED));
```

```js
// (ii) apply — cùng phiên mongosh (`d`, `LEGACY`, `EXPIRED` ở trên); modifiedCount phải = số của (i)
printjson(d.users.updateMany(LEGACY, { $unset: { failedLoginCount: 1, lockTransitionNonce: 1 } }));
printjson(d.users.updateMany(EXPIRED, { $unset: { lockedUntil: 1 } }));
```

```js
// (iii) chạy lại (ii) ⇒ cả hai `modifiedCount: 0` (idempotent); đếm lại (i) ⇒ 0 0
```

- Số của (ii) có thể lớn hơn (i) một chút với `EXPIRED` (khoá hết hạn giữa hai lần chạy) — chấp nhận; không bao giờ nhỏ
  hơn cho `LEGACY` (không còn code ghi field này). Diễn tập: `runs/87-X6-drills/drill-report.md` (AC5 của T4).

## 16. Lần triển khai đầu tiên — `db:bootstrap` (run 88, DEBT-164/165, D88.2–D88.14)

`db:bootstrap` tạo control-plane admin trên DB production **rỗng**: tenant `default-tenant`, resource `admin`
(`identifier = <ISSUER>/admin/`, scopes `admin.read admin.write`), client `fe-admin` (confidential,
`client_secret_basic`, grant `authorization_code refresh_token`, CORS rỗng) và **1** secret. Không bao giờ tạo/sửa user,
membership, Redis hay key ký. Mọi ghi + audit `ADMIN_BOOTSTRAPPED` nằm trong **một transaction** (cần replica set/mongos);
chạy song song hai lượt ⇒ tối đa một secret được cấp và in. Env của app (`validateEnv` đầy đủ; `ADMIN_SEED_EMAIL` không
cần ở production) + hai biến riêng (không vào env app):

- `BOOTSTRAP_FE_ADMIN_REDIRECT_URIS` — 1–10 URI cách nhau dấu phẩy, production chỉ `https` (vd.
  `https://admin.example.com/auth/callback`);
- `BOOTSTRAP_FE_ADMIN_POST_LOGOUT_REDIRECT_URIS` — tương tự (vd. `https://admin.example.com/`).

Tham số (allowlist, lạ ⇒ exit 1 không echo): `--operator <id>` (bắt buộc, `[a-z0-9._-]{2,64}`), `--ticket <ref>` (bắt buộc
với `--update-uris`/`--rotate-secret`), `--update-uris`, `--rotate-secret`, `--dry-run`. Exit: 0 = xong, 1 = lỗi/từ chối
(không ghi gì), 2 = URI của `fe-admin` đã lưu khác env (không ghi gì).

Chạy từ image BE production (cùng cách `admin-recover`), env app ở `<env app>` (file trong secret store, không commit):

```bash
IMG=<image BE đã deploy>
# 1. index trước (dry-run rồi chạy thật, runbook-ops §0)
docker run --rm --env-file <env app> "$IMG" node dist/database/mongo/sync-indexes.js --dry-run
docker run --rm --env-file <env app> "$IMG" node dist/database/mongo/sync-indexes.js
# 2. kiểm tham số + env, KHÔNG kết nối: người chứng kiến đọc to dòng `target:` và hai danh sách URI
docker run --rm --env-file <env app> -e BOOTSTRAP_FE_ADMIN_REDIRECT_URIS -e BOOTSTRAP_FE_ADMIN_POST_LOGOUT_REDIRECT_URIS \
  "$IMG" node dist/database/bootstrap.js --operator <id> --dry-run
# 3. chạy thật — `--log-driver none`: stdout có secret, KHÔNG để log driver của daemon (journald/awslogs/gelf/fluentd) chuyển đi
docker run --rm --log-driver none --env-file <env app> -e BOOTSTRAP_FE_ADMIN_REDIRECT_URIS -e BOOTSTRAP_FE_ADMIN_POST_LOGOUT_REDIRECT_URIS \
  "$IMG" node dist/database/bootstrap.js --operator <id>
```

- Bước 3 in **một lần** `OIDC_CLIENT_SECRET=<secret>` + "shown once…": chép ngay vào secret store của fe-admin (biến
  `OIDC_CLIENT_SECRET`), không dán vào ticket/chat; terminal không ghi log. Dòng JSON `{"alert":true,"action":"ADMIN_BOOTSTRAPPED",…}`
  dán vào kênh sự cố/thay đổi (CLI không có listener cảnh báo của app).
- Chạy lại cùng env ⇒ `fe-admin secret: unchanged (active credential exists)`, không in secret (an toàn để kiểm).
- Từ chối (exit 1): resource `admin` trỏ identifier khác; client khác tham chiếu `admin` khi chưa có resource; `fe-admin`
  có sẵn mà không admin-capable; thiếu index unique (⇒ làm lại bước 1); Mongo standalone.
4. Khởi động BE + fe-admin (fe-admin với `OIDC_CLIENT_SECRET` vừa chép).
5. Người quản trị đầu tiên tự `/register` + xác minh email (bootstrap in `usable super_admins: 0` + hướng dẫn).
6. Cấp `super_admin` bằng `db:admin-recover --email … --requested-by … --approved-by … --ticket …` (runbook-ops §3d, hai
   người).
7. Đăng nhập console (fe-admin luôn `prompt=login`); kiểm `GET /admin/audit?action=ADMIN_BOOTSTRAPPED` có sự kiện bước 3.
   Từ run 97 (DEBT-618, D97.20): BE đọc audit mỗi 60 s ⇒ alert `SsoAdminBootstrapped` (warning) **sẽ bắn** trong 30 phút
   sau bước 3 (và `SsoAdminRecovered` sau bước 6) — đây là dự kiến ở lần triển khai đầu, báo trước cho người trực; alert
   tự hết sau 30 phút. Ngoài lần đầu, alert này bắn mà không có thay đổi được duyệt ⇒ coi như sự cố.

Xử lý sự cố:

- **Exit 2 (URI khác)**: CLI in danh sách đã lưu và danh sách env. Nếu env đúng (vd. domain đặt sai lần đầu, không đăng nhập
  console để sửa được): chạy lại bước 3 với `--update-uris --ticket <ref>` ⇒ thay cả hai danh sách + audit
  `REDIRECT_URI_CHANGED`. Nếu DB đúng: sửa env.
- **Mất/lộ secret lần đầu** (hoặc CLI báo "committed but could not be printed"): bước 3 với `--rotate-secret --ticket <ref>`
  ⇒ mọi secret cũ của `fe-admin` bị thu hồi **ngay** (không grace), một secret mới in một lần; deploy lại fe-admin với secret
  mới. Khi console đã chạy, ưu tiên xoay secret qua admin API (có grace).

## 17. Triển khai run 89 — MFA TOTP + mã khôi phục (D89.22)

Trước deploy:
1. Sinh khoá `openssl rand -base64 32`; đặt `MFA_ENCRYPTION_KEYS=k1:<base64>` vào env của app **và** mọi CLI chạy
   `validateEnv` (`db:bootstrap`, `db:admin-recover`, `db:sync-indexes`). Thiếu/sai dạng ⇒ app và CLI **không khởi
   động** (lỗi chỉ nêu tên biến + vị trí phần tử). Khoá ví dụ của `.env.example` bị **từ chối** ở production. Lưu khoá ở
   secret store, **không** cùng chỗ backup Mongo; drill restore (runbook-ops §4) cần khoá này.
2. `ADMIN_MFA_REQUIRED` để trống (= `true`). `false` ở production ⇒ không khởi động.
3. Kiểm placeholder cũ (chỉ đọc, qua `d` đã in `DB:`): `print(d.users.countDocuments({ mfaSecret: { $exists: true } }))`
   phải = 0. Nếu > 0 ⇒ `$unset` theo mẫu §15 (dry-run in số trước, hai người duyệt).
4. `db:sync-indexes` như mọi lần (run 89 không thêm index).

Sau deploy:
- Mọi refresh family `resource=admin` cũ không có `mfaAt` ⇒ `invalid_grant` ở lần refresh kế ⇒ fe-admin đăng nhập lại một lần
  (bình thường, không phải sự cố).
- Mỗi admin vào console sẽ gặp trang "Two-step verification required" ⇒ `/account/mfa` ⇒ quét khoá bằng app authenticator,
  nhập mã, **lưu 10 mã khôi phục** ⇒ bị đăng xuất mọi nơi ⇒ đăng nhập lại (có bước 2) ⇒ console.
- Nên có **ít nhất hai** super_admin enroll xong trước khi rời ca: admin mất thiết bị mà không còn admin khác ⇒
  `admin-recover --reset-mfa` (runbook-ops §11).
- Theo dõi alert mới: `AUTH_MFA_THROTTLED`, `AUTH_MFA_LOCKED`, `MFA_DISABLED`, `ADMIN_USER_MFA_RESET`.

## 18. Triển khai run 94 — vé đặt lại mật khẩu (DEBT-661, D94.3–D94.7)

Thay đổi: link trong thư vẫn là `/reset#token=<43>`, nhưng trang giờ có hai bước. Bước 1, người dùng bấm `Continue`
(`POST /reset/code`): token bị tiêu thụ và đổi lấy vé 15' trong cookie `__Host-idp_reset` (HttpOnly, SameSite=Lax,
`Path=/`). Bước 2 (`POST /reset`) chỉ nhận mật khẩu và vé. Link còn trong lịch sử trình duyệt hết hiệu lực ngay khi bấm
`Continue`.

Trước deploy:
1. `db:sync-indexes` như mọi lần (dry-run trước, theo §16 / runbook-ops §0):
   ```bash
   docker run --rm --env-file <env app> "$IMG" node dist/database/mongo/sync-indexes.js --dry-run   # chỉ in đích
   docker run --rm --env-file <env app> "$IMG" node dist/database/mongo/sync-indexes.js
   ```
   Run 94 chỉ **thêm** một index `passwordresettokens`: `{ticketHash: 1}` unique, partial
   `{ticketHash: {$type: 'string'}}`. Không index nào bị xoá. Document cũ không có `ticketHash` nằm ngoài index.
   App chạy đúng cả khi chưa có index (đổi vé dùng `findOneAndUpdate` nguyên tử trên `tokenHash`); index chỉ chặn trùng
   vé và tăng tốc `GET /reset`.

Sau deploy:
- Link gửi **trước** deploy vẫn dùng được (cùng dạng, document cũ khớp `ticketHash: null`).
- Tab form một bước cũ đang mở lúc deploy ⇒ bấm "Change password" được 400 "Request failed". Token **không** bị tiêu thụ:
  người dùng mở lại link trong thư (hoặc nhập mã) và làm lại.
- Nếu Mongo lỗi đúng lúc đổi vé (lệnh đã áp dụng nhưng mất phản hồi) ⇒ token đã chết mà không có vé ⇒ người dùng xin
  link mới ở `/forgot`. Chấp nhận (D94.7).
- `/register` cho tài khoản chưa xác minh không gửi thư "finish" mới khi còn token đặt lại sống; document đã đổi vé mà
  chưa dùng (≤ 15') cũng tính là sống (D91.4). Chấp nhận.
- Thư, `/forgot`, `/verify-email` và `token-fragment.js` không đổi.
