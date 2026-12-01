# Run 103 — Dependabot PR #29 (gồm Playwright 1.65.1, DEBT-714) + PR #28 srvx 1.0.8 (DEBT-717) + DEBT-723 (M8, lane deps)

Tiêu chí: dùng được ở production; người dùng ủy quyền "việc nào tự quyết được thì làm" (2026-11-18), "tiếp tục" (2026-12-01). Đọc trước: `STATUS.md`, `plan.md` §12 (D96.x, D99.x, D100.x, D101.x, D102.x), `runs/100-deps4/` và `runs/99-deps3/` (run deps trước; lỗi Playwright 1.65.0 WebKit), `runs/101-tanstack-start/` (srvx, DEBT-717), `.github/dependabot.yml`, `pnpm-workspace.yaml`, `runbook-deploy.md` §7, `backlog.md` DEBT-714/717/723.

## Ràng buộc
- Hạ tầng chung: KHÔNG compose up / tạo container / FLUSH / drop DB không phải của mình / restart container. Vault test: chỉ `vg-b73-vault` qua `be/test/vault-preflight.mjs`. Image smoke fe-admin/be: image + container tạm, xoá theo tên chính xác.
- Không đọc/sửa `be/.env`, `be/keys`, `.vscode/mcp.json`, `.mcp.json`, `.claude/`, `.github/agents`. Không in secret/PEM header. Giá trị trông như secret trong test dựng lúc chạy (gitleaks).
- `pnpm install`/`pnpm view` từ registry npm cho dependency dự án: được phép. `pnpm -C e2e exec playwright install …` (browser của bản Playwright mới): được phép. Không `npx`/`dlx` gói lạ. Không `git stash`/checkout (working tree dùng chung).
- Quy tắc 14 ngày (`minimumReleaseAge: 20160`), không thêm exclude trừ ngoại lệ bảo mật high/critical.
- Đọc code qua CodeGraph MCP; terminal = Git Bash; pnpm 12 không có `-s`. Không commit (orchestrator commit).

## T1 [deps] PR #29 — nhóm npm-minor-patch 15 cập nhật (nhánh `origin/dependabot/npm_and_yarn/npm-minor-patch-fcafee5aac`)
- [x] backend-dev
@fastify/static 10.1.11 (đổi xử lý index nhiều root khi `wildcard:false` — kiểm static-assets/traversal), NestJS 12.5.1, @nestjs/swagger 12.1.2, @nestjs/cli 12.0.13, mongoose 9.12.2, nodemailer 10.6.0, eslint 10.15, typescript-eslint 8.73, lucide-react 1.73, user-event 14.6.12, eslint-plugin-react-refresh 0.5.8, **@playwright/test 1.64.1 → 1.65.1 (DEBT-714)**: X3 webkit phải 14/14 với browser mới; xanh ⇒ gỡ ignore `@playwright/test` 1.65.0 trong `dependabot.yml`, đóng DEBT-714; đỏ ⇒ tech-lead chốt (giữ 1.64.1 + ignore 1.65.1).

## T2 [deps/FE] PR #28 — fe-admin direct `srvx` 0.11.22 → 1.0.8 (DEBT-717)
- [x] frontend-dev
`fe-admin/serve.mjs` dùng srvx trực tiếp; 1.0 là major. Tech-lead: breaking API (`serve`, static, headers), đồng bộ với srvx 1.0.8 Start dùng; test: build + image smoke 18/18 (CSP/no-store/`//a` 404/static), tripwire phiên bản `protocol-relative-risk.test.ts` (srvx host 0.11.22).

## T3 [BE/test] DEBT-723 — unit test cho lớp phòng thủ thứ hai `link.userId !== userId` trong `MfaLoginService.complete`
- [x] backend-dev
Mutation (a1) run 102 sống sót; thêm unit (vé mang ý định lệch user ⇒ không `identities.link`, vẫn đăng nhập/không lộ) đỏ với mutant.

## Thứ tự
Tech-lead fold (T1–T3, D103.x cuối file + `review-techlead.md`) → backend-dev (T1, T3) → frontend-dev (T2) → senior → tester (gate đầy đủ: frozen + audit, typecheck ×4, lint, prettier, unit be/fe-admin/fe-sso-test, build + image smoke be/fe-admin, int FULL 2557, E2E 56, X3 42 trên Playwright mới, pentest on/off must 272/272, mutations 7/7, + phần tech-lead thêm).

## Quyết định tech-lead (D103.x, 2026-12-01) — chi tiết + bằng chứng: `review-techlead.md`

- **D103.1 (T1 #29, áp trừ Playwright)**: từ gốc repo
  `git diff develop...origin/dependabot/npm_and_yarn/npm-minor-patch-fcafee5aac -- be/package.json fe-admin/package.json fe-sso-test/package.json pnpm-lock.yaml | git apply`
  (**không** lấy `e2e/package.json`). develop chưa đổi manifest/lockfile kể từ base của PR (`56ee316`), nên diff áp sạch. Mọi bản đều ≥ 14 ngày, trẻ nhất là mongoose 9.12.2 (2026-11-16T20:01Z). Giữ nguyên mọi override/pin, trừ D103.4. Nếu gặp `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION` thì dừng, báo tech-lead, **không** thêm exclude.
- **D103.2 (T1, DEBT-714 vẫn đỏ ⇒ giữ 1.64.1)**: spike X3 trên Playwright 1.65.1 (WebKit 2388) cho chromium 14/14, firefox 14/14, **webkit 8/14**. 6 case `Error: Assertion error` là các case cross-site và SSO, cùng nhóm với run 99. Release note 1.65.1 chỉ sửa 2 lỗi không liên quan (#43936, #43934), và `assert(!this._provisionalPage)` trong `_onTargetCreated` vẫn còn trong `coreBundle.js`.
  - `e2e/package.json` giữ `@playwright/test` **1.64.1**.
  - `.github/dependabot.yml`: ignore `@playwright/test` với `versions: ['1.65.0', '1.65.1']`, comment "Run 103 (D103.2): 1.65.1 still fails X3 webkit 8/14 (same driver assert). Remove once a newer release keeps X3 webkit 14/14 (DEBT-714)."
  - Ghi chú DEBT-714 trong `backlog.md`: "run 103: thử 1.65.1, X3 webkit 8/14 (assert như 1.65.0), giữ 1.64.1 + ignore 1.65.1; chờ 1.65.2/1.66".
  - **Cấm** sửa test hoặc bỏ webkit khỏi X3 để né lỗi.
- **D103.3 (T2 #28, srvx 1.0.8, có breaking)**: áp `git diff develop...origin/dependabot/npm_and_yarn/srvx-1.0.8 -- fe-admin/package.json pnpm-lock.yaml | git apply` **sau** D103.1 (đã thử: áp sạch lên lockfile #29). frontend-dev sửa:
  1. `fe-admin/serve.mjs`: `srvx/static` 1.0 **bỏ `serveStatic`**, chỉ còn export `staticMiddleware` (cùng chữ ký `(req, next)`). Đổi import và lời gọi. Không đổi thì `serve.mjs` không boot: `SyntaxError: The requested module 'srvx/static' does not provide an export named 'serveStatic'`.
  2. `staticMiddleware` 1.0 tự trả `400 "Bad Request"` khi percent-encoding hỏng (`decodeURI` ném lỗi) và `416` khi Range ngoài file. Middleware `assets` hiện gắn `cache-control: public, max-age=31536000, immutable` lên mọi response không phải miss. Sửa thành `if (!found || found.status >= 400) return next();`: lỗi rơi về app 404 có header A7, đúng như hành vi 0.11 (bản đó không decode, không có range).
  3. Test:
     - `protocol-relative-risk.test.ts`: tripwire `"0.11.22"` ⇒ `"1.0.8"`.
     - `serve-mjs-risk.test.ts:178`: content-type ⇒ `"text/javascript; charset=utf-8"`, vì 1.0 thêm charset cho `text/*`. Check 5 của `docker-smoke.sh` so prefix nên không đổi.
     - Thêm **2 case** vào `serve-mjs-risk` (chạy `serve.mjs` thật): (a) `GET /assets/%E0%A4%A` ⇒ 404 từ app (có CSP), `cache-control` không chứa `immutable`; (b) `GET /assets/<hashed>.js` kèm `Range: bytes=999999999-` ⇒ 404 từ app, không có `immutable`. Bỏ điều kiện `found.status >= 400` thì (a) và (b) phải đỏ.
     - fe-admin unit **1669 + 2 = 1671**.
  4. Không đổi: `serve({ fetch, gracefulShutdown, middleware })`, `server.ready()` (vẫn reject khi listen lỗi), `server.node.server`. Chấp nhận các hành vi mới: ETag/Last-Modified/304, `Accept-Ranges`/206, dotfile bị từ chối mặc định, nén br/gzip on-the-fly (file ≥ 1 KiB).
- **D103.4 (T1, glob GHSA-qxr8-q827-836c, moderate)**: `pnpm audit` báo glob 14.0.4 (khoảng `>=13.0.5 <=14.0.5`) trên cả develop lẫn #29, qua `@fastify/static`, jest và nest-cli. Lỗi không reachable vì be dùng `@fastify/static` với `wildcard` mặc định (true), không gọi glob lúc chạy. Fix rẻ nên làm luôn: trong `pnpm-workspace.yaml` đổi override `'glob@>=9.0.0 <14.0.2': 14.0.4` ⇒ `'glob@>=9.0.0 <14.0.6': 14.0.6` (14.0.6 phát hành 2026-11-12, đã ≥ 14 ngày). Thêm vào comment run 83: "Run 103 (D103.4): 14.0.6 for GHSA-qxr8-q827-836c (moderate)." Đã thử: lockfile chỉ đổi `glob@14.0.4` ⇒ `14.0.6` (dependency giữ nguyên), frozen pass, `pnpm audit` cho "No known vulnerabilities found", be unit và build xanh.
- **D103.5 (T1, các gói còn lại, không sửa code)**:
  - `@fastify/static` 10.1.11 chỉ đổi khoá `indexDirs` trong nhánh `wildcard:false`, be không dùng nhánh này.
  - Nest 12.5.1 chỉ sửa microservices, ParseDatePipe và nunjucks, đều không dùng.
  - mongoose 9.12.2 siết `sanitizeFilter`/`sanitizeProjection` và đổi `replaceOne` (be không dùng), sửa `addToSet` BigInt (be chỉ `$addToSet` chuỗi role).
  - nodemailer 10.6 thêm tuỳ chọn `socketCloseTimeout` (be không đặt) và sửa đóng TLS trên Node 27.
  - eslint 10.15 / ts-eslint 8.73: lint ×3 exit 0, không có lỗi mới. Prettier sạch. `styles.css` không đổi.
- **D103.6 (T3 DEBT-723, unit test)**: sửa `be/src/modules/mfa/mfa-login.service.spec.ts`.
  - `harness` nhận thêm `link?: Record<string, string>` và đặt `ticket.link = JSON.stringify(link)`. Thay stub `{ link: async () => ({}) }` bằng `identities = { link: jest.fn(async () => ({})) }`, trả `identities` ra ngoài.
  - Thêm `describe('MfaLoginService.complete link intent (DEBT-723)')` với 2 case:
    1. Control: intent có `userId` trùng user của vé ⇒ `signed_in`, không có `linkRefused`, `identities.link` được gọi 1 lần, có `ACCOUNT_LINKED`.
    2. Intent có `userId` khác ⇒ `{kind:'signed_in', linkRefused:true}`, `identities.link` **không** được gọi, `sessions.revoke` không được gọi, có `AUTH_LOGIN_SUCCESS`, **không** có `ACCOUNT_LINKED`.
  - Tech-lead đã thử: 6/6 xanh. Thay `link.userId !== userId` bằng `false` thì case 2 đỏ (1 failed). Chạy `prettier --write`, vì dòng `harness({...})` dài.
  - be unit **1365 + 2 = 1367**. Không sửa code sản phẩm. Đóng DEBT-723.
- **D103.7 (thứ tự áp; #29 và #28 cùng sửa lockfile)**:
  1. D103.1 (`git apply` #29 trừ e2e), rồi `git apply` #28 (D103.3).
  2. Sửa tay `pnpm-workspace.yaml` (D103.4). `e2e/package.json` không đổi.
  3. `pnpm install` (không frozen), rồi `pnpm install --frozen-lockfile` ⇒ phải có "Lockfile passes supply-chain policies". `git diff develop -- pnpm-lock.yaml` **không** được có dòng `playwright`. So với lockfile #29+#28 chỉ được khác ở: `@playwright/test`/`playwright`/`playwright-core` 1.65.1 ⇒ 1.64.1, key override glob, `glob@14.0.4` ⇒ `14.0.6`. Có gì khác ⇒ dừng, báo.
  4. `dependabot.yml` (D103.2), ghi chú DEBT-714, code + test D103.3 và D103.6.
- **D103.8 (gate tester, một lượt trên working tree sau D103.1–D103.7)**:
  - Lockfile: sha256 trước = sau `pnpm install --frozen-lockfile`. `pnpm audit --audit-level high` exit 0, `pnpm audit` không còn GHSA-qxr8.
  - `pnpm typecheck` ×4, `pnpm lint`, `pnpm -C be exec prettier --check "src/**/*.ts" "test/**/*.ts"`.
  - Unit: be **1367**, fe-admin **1671**, fe-sso-test **269**. `serve-mjs-risk` phải **chạy**, không skip, nên build fe-admin trước. Mutation tay: bỏ check `link.userId` ⇒ D103.6 case 2 đỏ; bỏ `found.status >= 400` ⇒ D103.3 (a)/(b) đỏ.
  - Build: be (`styles.css` không đổi), fe-admin (+ `check:bundle` 0 hit), fe-sso-test. `gen:api` ⇒ `schema.d.ts` không đổi (swagger 12.1.2).
  - **Image smoke fe-admin 18/18 local (bắt buộc, srvx 1.0)**: chạy `fe-admin/scripts/docker-smoke.sh`, image và container tạm xoá theo tên chính xác. Thêm 2 curl tay vào container: `/assets/%E0%A4%A` ⇒ 404 có CSP; asset kèm `Accept-Encoding: br` ⇒ 200, `content-encoding: br`, `immutable`, `nosniff`. Phần be image (14 check) để job CI `be-image`.
  - **Int FULL 2557**: chạy Mailpit 220 trước (phủ nodemailer 10.6). `b74-tester` static traversal phủ `@fastify/static` 10.1.11, Mongo 7 rs0 phủ mongoose 9.12.2.
  - E2E **56**. **X3 42 (14/14/14) trên Playwright 1.64.1** với browser đã có (chromium-1248, firefox-1555, webkit-2370), không cài lại. Pentest on/off must **272/272**. Mutations **7/7**.
  - Bỏ: vault/drill (jose và key không đổi), sentinel (ioredis không đổi).
  - Sau push: CI 9/9 xanh.
- **D103.9 (PR trên GitHub; orchestrator làm sau push + CI xanh)**: #28 tự đóng khi develop có srvx 1.0.8. #29 sẽ không tự đóng vì thiếu Playwright 1.65.1 ⇒ comment "Applied on develop in <commit> except @playwright/test 1.65.1: X3 WebKit still hits the 1.65.0 driver assert (8/14); kept 1.64.1 and ignored 1.65.1 in dependabot.yml (DEBT-714)." rồi đóng.
- Không mở DEBT mới. Số trống kế tiếp vẫn là DEBT-724.
- **D103.10 (retry 1 sau CI #88 đỏ, ngoại lệ bảo mật runbook-deploy §7)**: GHSA-ghv9-86vm-4v8m (critical, công bố 2026-12-01T02:58Z): `cross-spawn` >=7.0.0 <7.1.0, command injection qua `cmd.exe` khi spawn batch file trên Windows. Lock có 7.0.6 qua `eslint` (2 snapshot) và `jest-changed-files>execa@5.1.1`, chỉ dev/build; `pnpm --filter @sso-idp/be why cross-spawn --prod` và `--filter @sso-idp/fe-admin ... --prod` rỗng, `be/dist` + `fe-admin/dist` không chứa ⇒ **không ảnh hưởng image production** (Linux, không có trong runtime deps). Chọn **7.1.2** (2026-11-29T03:57Z), không phải 7.1.0: đọc diff tarball 7.0.6→7.1.0→7.1.1→7.1.2 (repo không có CHANGELOG): 7.1.0 = bản vá chính (escape riêng cho `.bat/.cmd`, chặn CR/LF, `%VAR%`, `/e:on /v:off`); 7.1.1 = vá thêm các đường vòng (tên lệnh có khoảng trắng/tab/`"`, PATHEXT của env con); 7.1.2 = sửa hồi quy của 7.1.1 (tên batch quote theo PATH làm `%~dp0` sai thư mục ⇒ hỏng cmd-shim kiểu `node_modules/.bin/*.cmd`). `pnpm-workspace.yaml`: override `'cross-spawn@>=7.0.0 <7.1.0': 7.1.2` + `minimumReleaseAgeExclude: [cross-spawn@7.1.2]` kèm GHSA/D103.10/hạn. **Hạn gỡ exclude: 2026-12-14** (7.1.2 đủ 14 ngày 2026-12-13T03:57Z), gỡ ở lần bump kế tiếp sau ngày đó; gỡ override khi mọi parent tự resolve >=7.1.0 (DEBT-725). Lockfile chỉ đổi cross-spawn (key override, 7.0.6 ⇒ 7.1.2, 3 tham chiếu). Mở DEBT-725; số trống kế tiếp DEBT-726.
