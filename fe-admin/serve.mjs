// Production entry of the fe-admin BFF (run 52, A9): `node serve.mjs` after `vite build`.
// - `dist/server/server.js` is a Web Fetch handler (`export default { fetch }`) that opens no port;
//   srvx's programmatic API serves it on HOST/PORT (srvx defaults). Its CLI is not used: it loads
//   `.env` files from the cwd and serves static files before the app, without our headers.
// - No `.env` is read here (no dotenv, no --env-file): configuration comes from the process env only.
// - Trust proxy stays off: absolute URLs are built from APP_URL, never from Host/X-Forwarded-*.
import { fileURLToPath } from "node:url";
import { serve } from "srvx";
import { staticMiddleware } from "srvx/static";

const app = (await import("./dist/server/server.js")).default;

// Boot self-check: with an invalid env the app answers 500 to everything (names already logged by
// the env validation), so exit instead of living on broken. No env value is printed.
const check = await app.fetch(new Request("http://localhost/healthz"));
if (check.status !== 200) {
  console.error("fe-admin: startup self-check failed (see errors above)");
  process.exit(1);
}

// Only the hashed client assets, only from dist/client (never dist/ or dist/server). A miss goes on
// to the app, whose 404 carries the A7 headers.
const statics = staticMiddleware({ dir: fileURLToPath(new URL("./dist/client", import.meta.url)) });

async function assets(request, next) {
  if (request.method !== "GET" && request.method !== "HEAD") return next();
  if (!new URL(request.url).pathname.startsWith("/assets/")) return next();
  const found = await statics(request, () => undefined);
  // srvx 1.0 answers 400 (broken percent-encoding) and 416 (Range past the end) itself: those must not
  // carry `immutable` and must get the A7 headers, so they go on to the app's 404 like a miss (D103.3).
  if (!found || found.status >= 400) return next();
  // Set the headers on srvx's own response, which pipes the file stream to the socket. Never re-wrap
  // `found.body` in a new Response (run 92): that turns the file into a web byte stream, and a client
  // closing the socket right after the last byte (curl) cancels it while a read is pending; undici then
  // closes the cancelled stream and the throw (ERR_INVALID_STATE) kills the process.
  found.headers.set("x-content-type-options", "nosniff");
  found.headers.set("cache-control", "public, max-age=31536000, immutable");
  return found;
}

// DEBT-724 (D104.14): Start answers a broken percent-encoding (`/x/%E0%A4%A`) with a bare 400 before
// our security-headers layer. An app response without a CSP gets a minimal locked-down set; one that has
// it (every response of the A7 layer, with its nonce) is never touched. Headers are set on the app's own
// Response, never a new Response(res.body) (run 92).
const FALLBACK_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
async function withFallbackHeaders(request) {
  const res = await app.fetch(request);
  if (res.headers.has("content-security-policy")) return res;
  try {
    res.headers.set("content-security-policy", FALLBACK_CSP);
    res.headers.set("x-content-type-options", "nosniff");
    if (!res.headers.has("cache-control")) res.headers.set("cache-control", "no-store");
    res.headers.set("referrer-policy", "no-referrer");
  } catch {
    // Immutable headers (Response.redirect, a fetch() response passed through): sent as they are.
  }
  return res;
}

const server = serve({ fetch: withFallbackHeaders, gracefulShutdown: true, middleware: [assets] });
// srvx swallows a listen error (EADDRINUSE, EACCES on a port < 1024 as uid 1000) and the process would
// then end with code 0 and no log: fail loudly instead, so the orchestrator restarts it (DEBT-384).
await server.ready().catch((error) => {
  console.error(`fe-admin: listen failed: ${error.code ?? error.name}`);
  process.exit(1);
});
// srvx closes the HTTP server on SIGTERM/SIGINT (graceful, 5 s). Then exit: the session Redis client
// (reconnect timers) would otherwise keep the process alive until the container is killed.
server.node.server.once("close", () => process.exit(0));
