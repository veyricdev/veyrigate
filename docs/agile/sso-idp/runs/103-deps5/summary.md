# Summary — PR #29 + #28 + DEBT-717/723 (M8, deps) — ✅ PASS 3/3 (retry 1)
- Phạm vi: T1 PR #29 áp 14/15 gói (NestJS 12.5.1, @nestjs/swagger 12.1.2, mongoose 9.12.2, nodemailer 10.6, @fastify/static 10.1.11, eslint 10.15, typescript-eslint 8.73, lucide-react 1.73…), Playwright 1.65.1 KHÔNG bump; T2 PR #28 fe-admin srvx 0.11.22 → 1.0.8 (DEBT-717); T3 unit DEBT-723; thêm override glob 14.0.6 (GHSA-qxr8 moderate có sẵn).
- Commit: `7e5d521` (code, CI #88 đỏ audit) + `ef741f1` (retry 1, CI #89 9/9 xanh), docs close riêng.
- Quyết định: DEBT-714 giữ mở — Playwright 1.65.1 X3 webkit 8/14 (cùng assert `_WKPage._onTargetCreated` như 1.65.0) ⇒ `dependabot.yml` ignore `['1.65.0','1.65.1']`, giữ 1.64.1. srvx 1.0 bỏ `serveStatic` ⇒ `serve.mjs` dùng `staticMiddleware` + chuyển response lỗi (400/416) cho app để không mang `immutable` và có header A7.
- Bug tránh được: áp nguyên PR #28 thì fe-admin không boot; Range ngoài file sẽ trả 416 có `immutable`.
- Retry 1 (CI #88 đỏ `pnpm audit`): advisory mới GHSA-ghv9-86vm-4v8m (critical, 2026-12-01) cross-spawn <7.1.0 (chỉ eslint/jest, không vào image) ⇒ D103.10 ngoại lệ bảo mật: override 7.1.2 + `minimumReleaseAgeExclude` exact, hạn 2026-12-14 (DEBT-725).
- Senior so song song srvx 0.11 vs 1.0 trên build thật: header/nén/304/Range/traversal giống; 400 trần cho percent-encoding hỏng là hành vi có sẵn của Start (DEBT-724 💭).
- Gate: lockfile frozen + audit sạch, typecheck ×4, lint, be 1367, fe-admin 1671, fe-sso-test 269, image smoke fe-admin 18/18 + curl tay, int 2557, E2E 56, X3 42 (1.64.1), pentest on/off must 272/272, mutations 7/7, 2 mutant tay đỏ.
- Đóng: DEBT-717, DEBT-723. Mở: DEBT-724 💭, DEBT-725 (gỡ exclude cross-spawn). DEBT-714 vẫn mở.
- ⚠ Deploy: build lại image be + fe-admin, không đổi env/RP. PR #28/#29 đã tự đóng sau push.
