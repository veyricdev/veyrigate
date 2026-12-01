// Server-only env (plan §1.4, A2). Never import from route/component code: the marker below makes
// Start's import protection fail the client build if anything client-side pulls this module in,
// and `pnpm check:bundle` scans the client assets for the variable names as a second net.
import "@tanstack/react-start/server-only";
import { createEnv } from "@t3-oss/env-core";
import { z } from "@/lib/zod";

type Source = Record<string, string | undefined>;

// Custom messages on purpose: the validation error is logged, so it must never echo the received
// value (secrets). Only variable names + these fixed messages reach the log.
const required = { error: "is required" };
const url = () => z.url({ error: "must be a valid URL" });
const httpsUrl = () =>
  z.url({ error: "must be a valid https URL", protocol: /^https$/ });
const secret = () => z.string(required).min(32, { error: "must be at least 32 characters" });
// Production session Redis (D97.22, DEBT-280): TLS and a dedicated ACL user (`~fea:*`), never the
// `default` user. One fixed message for every failure, so the URL (maybe with a password) is never echoed.
const REDIS_PROD = "must be a rediss:// URL with an ACL username in production";
function aclUsername(v: string): string {
  try {
    return decodeURIComponent(new URL(v).username);
  } catch {
    return "";
  }
}
const prodRedisUrl = () =>
  z
    .url({ error: REDIS_PROD, protocol: /^rediss$/, abort: true })
    .refine((v) => !["", "default"].includes(aclUsername(v)), { error: REDIS_PROD });

/** `host:port` / `[v6]:port` => {host, port}; null when malformed (as BE `parseHostPort`). */
function parseHostPort(value: string): { host: string; port: number } | null {
  const m = /^(?:\[([0-9A-Fa-f:.]+)\]|([^\s:@/[\]]+)):(\d{1,5})$/.exec(value);
  const port = m ? Number(m[3]) : 0;
  return m && port >= 1 && port <= 65535 ? { host: (m[1] ?? m[2])!, port } : null;
}
const SENTINELS_FORMAT = "must be host:port[,host:port...]";
const sentinelList = () =>
  z.string().transform((v, ctx) => {
    const list = v.split(",").map((s) => parseHostPort(s.trim()));
    if (list.some((x) => x === null)) {
      ctx.addIssue({ code: "custom", message: SENTINELS_FORMAT });
      return z.NEVER;
    }
    return list as Array<{ host: string; port: number }>;
  });

// Variables that only mean something in Sentinel mode (URL mode carries them in SESSION_REDIS_URL).
const SENTINEL_ONLY = [
  "SESSION_REDIS_SENTINEL_MASTER",
  "SESSION_REDIS_SENTINEL_PASSWORD",
  "SESSION_REDIS_USERNAME",
  "SESSION_REDIS_PASSWORD",
  "SESSION_REDIS_DB",
  "SESSION_REDIS_TLS",
] as const;

/**
 * Cross-variable rules of the session Redis mode (D104.8/9, DEBT-701), on the raw source: exactly one
 * of SESSION_REDIS_URL / SESSION_REDIS_SENTINELS; Sentinel-only variables only with SENTINELS; in
 * production Sentinel mode an ACL user (not `default`) + password and an explicit SESSION_REDIS_TLS.
 * Fixed messages only, never a value.
 */
function redisModeIssues(source: Source, production: boolean): string[] {
  const has = (name: string) => source[name] !== undefined && source[name] !== "";
  const issues: string[] = [];
  const sentinel = has("SESSION_REDIS_SENTINELS");
  if (has("SESSION_REDIS_URL") === sentinel) {
    issues.push(
      sentinel
        ? "SESSION_REDIS_URL: must not be set together with SESSION_REDIS_SENTINELS"
        : "SESSION_REDIS_URL: set SESSION_REDIS_URL (standalone) or SESSION_REDIS_SENTINELS (Sentinel)",
    );
  }
  if (!sentinel) {
    for (const name of SENTINEL_ONLY) {
      if (has(name)) issues.push(`${name}: is only used with SESSION_REDIS_SENTINELS (standalone: put it in SESSION_REDIS_URL)`);
    }
    return issues;
  }
  if (!has("SESSION_REDIS_SENTINEL_MASTER")) issues.push("SESSION_REDIS_SENTINEL_MASTER: is required with SESSION_REDIS_SENTINELS");
  if (production) {
    if (!has("SESSION_REDIS_USERNAME") || source.SESSION_REDIS_USERNAME === "default") {
      issues.push("SESSION_REDIS_USERNAME: must be an ACL username other than default in production");
    }
    if (!has("SESSION_REDIS_PASSWORD")) issues.push("SESSION_REDIS_PASSWORD: is required in production");
    if (!has("SESSION_REDIS_TLS")) issues.push("SESSION_REDIS_TLS: must be set to true or false in production");
  }
  return issues;
}

function schema(production: boolean) {
  const publicUrl = production ? httpsUrl : url;
  return {
    OIDC_ISSUER: publicUrl(),
    OIDC_CLIENT_ID: z.string(required).min(1, required),
    OIDC_CLIENT_SECRET: secret(),
    // Keys the Redis session id (HMAC) and encrypts the token blob (AES-256-GCM via HKDF): run 42.
    SESSION_SECRET: secret(),
    // Session store (Q-42.1, DEBT-265): Redis, keys prefixed `fea:`. Dev `/1`, E2E `/2`.
    // Exactly one of SESSION_REDIS_URL / SESSION_REDIS_SENTINELS (D104.8, `redisModeIssues`).
    SESSION_REDIS_URL: (production ? prodRedisUrl() : url()).optional(),
    // Sentinel mode (DEBT-701): `host:port[,...]` + master name; credentials, db and TLS only here.
    SESSION_REDIS_SENTINELS: sentinelList().optional(),
    SESSION_REDIS_SENTINEL_MASTER: z.string().regex(/^[A-Za-z0-9._-]+$/, { error: "has an invalid format" }).optional(),
    SESSION_REDIS_SENTINEL_PASSWORD: z.string().optional(),
    SESSION_REDIS_USERNAME: z.string().optional(),
    SESSION_REDIS_PASSWORD: z.string().optional(),
    SESSION_REDIS_DB: z
      .string()
      .regex(/^[0-9]+$/, { error: "must be a whole number >= 0" })
      .transform(Number)
      .optional(),
    // true => TLS to the master/replicas and to the sentinels; false => plaintext (internal network only).
    SESSION_REDIS_TLS: z
      .enum(["true", "false"], { error: "must be true or false" })
      .transform((v) => v === "true")
      .optional(),
    ADMIN_API_BASE_URL: publicUrl(),
    // Resource indicator (RFC 8707) the admin API access token is minted for.
    ADMIN_API_RESOURCE: url(),
    // Bare origin: redirect URIs are built from it, so no path and no trailing slash.
    APP_URL: publicUrl().refine((v) => URL.canParse(v) && new URL(v).origin === v, {
      error: "must be an origin without path or trailing slash",
    }),
  };
}

export type ServerEnv = ReturnType<typeof parseServerEnv>;

/**
 * Production = a production build (`import.meta.env.PROD`, set by `vite build` whatever NODE_ENV
 * the server is started with) OR `NODE_ENV=production` (DEBT-274).
 */
export function isProduction(source: Source): boolean {
  return import.meta.env.PROD === true || source.NODE_ENV === "production";
}

function fail(lines: string[]): never {
  const message = `Invalid server environment variables:\n${lines.map((l) => `  - ${l}`).join("\n")}`;
  // eslint-disable-next-line no-console -- variable names + schema messages only, never a value
  console.error(message);
  throw new Error(message);
}

/** Validates `source` (copied, never mutated). Throws an error that names variables only. */
export function parseServerEnv(source: Source) {
  const production = isProduction(source);
  const modeIssues = redisModeIssues(source, production);
  const env = createEnv({
    server: schema(production),
    runtimeEnv: { ...source },
    emptyStringAsUndefined: true,
    onValidationError: (issues) =>
      fail([
        ...issues.map((i) => {
          const key = i.path?.map((p) => (typeof p === "object" ? p.key : p)).join(".") ?? "?";
          return `${String(key)}: ${i.message}`;
        }),
        ...modeIssues,
      ]),
  });
  if (modeIssues.length) fail(modeIssues);
  if (production && env.SESSION_REDIS_SENTINELS && env.SESSION_REDIS_TLS === false) {
    // D104.9: same model as the IdP Sentinel (runbook-deploy §10). Once per process (`serverEnv` caches).
    // eslint-disable-next-line no-console -- fixed message, never a value
    console.warn("session Redis Sentinel without TLS: internal network only");
  }
  return env;
}

let cached: ServerEnv | undefined;

/** The single accessor for server env (validated once, from process.env). */
export function serverEnv(): ServerEnv {
  cached ??= parseServerEnv(process.env);
  return cached;
}
