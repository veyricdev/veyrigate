// @vitest-environment node
// Tester (run 41): risk matrix for the server env schema — every variable missing/malformed on its
// own, secret length boundary, APP_URL origin shape, https in production, no value echo.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseServerEnv } from "@/server/env";

const valid: Record<string, string> = {
  OIDC_ISSUER: "http://localhost:4000",
  OIDC_CLIENT_ID: "fe-admin",
  OIDC_CLIENT_SECRET: "x".repeat(32),
  SESSION_SECRET: "y".repeat(32),
  ADMIN_API_BASE_URL: "http://localhost:4000",
  ADMIN_API_RESOURCE: "http://localhost:4000/admin/",
  APP_URL: "http://localhost:3000",
  SESSION_REDIS_URL: "redis://localhost:6379/1",
};
const NAMES = Object.keys(valid);
const URL_NAMES = ["OIDC_ISSUER", "ADMIN_API_BASE_URL", "ADMIN_API_RESOURCE", "APP_URL", "SESSION_REDIS_URL"];
const SECRET_NAMES = ["OIDC_CLIENT_SECRET", "SESSION_SECRET"];
const PUBLIC_URL_NAMES = ["OIDC_ISSUER", "ADMIN_API_BASE_URL", "APP_URL"];
const prod = {
  ...valid,
  NODE_ENV: "production",
  OIDC_ISSUER: "https://idp.example.com",
  ADMIN_API_BASE_URL: "https://api.example.com",
  ADMIN_API_RESOURCE: "https://api.example.com/admin/",
  APP_URL: "https://admin.example.com",
  SESSION_REDIS_URL: "rediss://fea@redis.example.com:6380/0",
};

let logged: string[];
beforeEach(() => {
  logged = [];
  vi.spyOn(console, "error").mockImplementation((...a) => void logged.push(a.map(String).join(" ")));
});
afterEach(() => vi.restoreAllMocks());

function errorOf(source: Record<string, string | undefined>): Error {
  try {
    parseServerEnv(source);
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected parseServerEnv to throw");
}

describe("each variable on its own", () => {
  it.each(NAMES)("missing %s => throws naming it", (name) => {
    const { [name]: _omit, ...rest } = valid;
    expect(errorOf(rest).message).toMatch(new RegExp(`- ${name}: `));
  });

  it.each(NAMES)("empty %s => same error as missing (emptyStringAsUndefined)", (name) => {
    const { [name]: _omit, ...rest } = valid;
    const empty = errorOf({ ...valid, [name]: "" }).message;
    expect(empty).toMatch(new RegExp(`- ${name}: `));
    expect(empty).toBe(errorOf(rest).message);
  });

  it.each(URL_NAMES)("malformed %s => throws naming it, never echoing the value", (name) => {
    const bad = "canary-url-9c1e not a url";
    const err = errorOf({ ...valid, [name]: bad });
    expect(err.message).toContain(`${name}: must be a valid URL`);
    expect(err.message).not.toContain("canary-url");
    expect(logged.join("\n")).not.toContain("canary-url");
  });

  it("lists every missing variable at once (operator fixes all in one go)", () => {
    const msg = errorOf({}).message;
    for (const name of NAMES) expect(msg).toContain(`${name}:`);
  });
});

describe("secrets", () => {
  it.each(SECRET_NAMES)("%s: 31 chars rejected, 32 accepted (boundary)", (name) => {
    const short = "canary-" + "k".repeat(24);
    expect(short).toHaveLength(31);
    const err = errorOf({ ...valid, [name]: short });
    expect(err.message).toContain(`${name}: must be at least 32 characters`);
    expect(err.message + logged.join("\n")).not.toContain("canary-");
    expect(() => parseServerEnv({ ...valid, [name]: "k".repeat(32) })).not.toThrow();
  });

  it("does not echo other (valid) secrets when a different variable fails", () => {
    const err = errorOf({ ...valid, OIDC_CLIENT_SECRET: "c".repeat(40), SESSION_SECRET: "s".repeat(40), APP_URL: "nope" });
    expect(err.message + logged.join("\n")).not.toContain("c".repeat(40));
    expect(err.message + logged.join("\n")).not.toContain("s".repeat(40));
  });
});

describe("APP_URL is a bare origin", () => {
  it.each([
    "http://localhost:3000/",
    "http://localhost:3000/admin",
    "http://localhost:3000?next=/x",
    "http://localhost:3000#frag",
    "http://user:pw@localhost:3000",
    "HTTP://LOCALHOST:3000",
  ])("rejects %s", (APP_URL) => {
    expect(errorOf({ ...valid, APP_URL }).message).toContain("APP_URL");
    expect(logged.join("\n")).not.toContain("user:pw");
  });

  it.each(["http://localhost:3000", "https://admin.example.com", "https://admin.example.com:8443"])(
    "accepts %s",
    (APP_URL) => {
      expect(parseServerEnv({ ...valid, APP_URL }).APP_URL).toBe(APP_URL);
    },
  );
});

describe("production requires https", () => {
  it("accepts an all-https production env", () => {
    expect(parseServerEnv(prod).APP_URL).toBe("https://admin.example.com");
  });

  it.each(PUBLIC_URL_NAMES)("%s=http:// in production => throws naming it", (name) => {
    const err = errorOf({ ...prod, [name]: "http://plain.example.com" });
    expect(err.message).toContain(`${name}: must be a valid https URL`);
  });

  it.each(PUBLIC_URL_NAMES)("%s with a non-http scheme in production => throws", (name) => {
    expect(errorOf({ ...prod, [name]: "javascript:alert(1)" }).message).toContain(name);
  });

  it("http public URLs stay allowed outside production (local dev)", () => {
    expect(() => parseServerEnv({ ...valid, NODE_ENV: "development" })).not.toThrow();
    expect(() => parseServerEnv({ ...valid, NODE_ENV: "test" })).not.toThrow();
  });
});

describe("production session Redis: rediss:// + ACL username (D97.22, DEBT-280)", () => {
  const MSG = "SESSION_REDIS_URL: must be a rediss:// URL with an ACL username in production";
  // Built at run time: no URL-with-password literal in the source (gitleaks).
  const pw = "canary-" + "r".repeat(20);

  it.each([
    ["plain redis:// with a user", `redis://fea:${pw}@redis.example.com:6379/0`],
    ["rediss:// without a user", `rediss://:${pw}@redis.example.com:6380/0`],
    ["rediss:// as the default user", `rediss://default:${pw}@redis.example.com:6380/0`],
    ["rediss:// as a percent-encoded default user", `rediss://%64efault:${pw}@redis.example.com:6380/0`],
    ["another scheme", `https://fea:${pw}@redis.example.com/`],
    ["not a URL", `canary-${pw} not a url`],
  ])("rejects %s, naming the variable only", (_label, SESSION_REDIS_URL) => {
    const err = errorOf({ ...prod, SESSION_REDIS_URL });
    expect(err.message.split(MSG)).toHaveLength(2); // exactly one line, not one per failed check
    const out = err.message + logged.join("\n");
    expect(out).not.toContain(pw);
    expect(out).not.toContain("redis.example.com");
    expect(out).not.toContain("redis://"); // the fixed message says `rediss://`, never the value
  });

  it.each(["rediss://fea@redis.example.com:6380/0", `rediss://fea:${pw}@redis.example.com:6380/0`, "rediss://fea@10.0.0.5"])(
    "accepts %s",
    (SESSION_REDIS_URL) => {
      expect(parseServerEnv({ ...prod, SESSION_REDIS_URL }).SESSION_REDIS_URL).toBe(SESSION_REDIS_URL);
    },
  );

  it("a production build (import.meta.env.PROD) enforces it without NODE_ENV", () => {
    vi.stubEnv("PROD", true);
    try {
      expect(errorOf({ ...prod, NODE_ENV: undefined, SESSION_REDIS_URL: "redis://localhost:6379/1" }).message).toContain(MSG);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("outside production redis:// without a user stays allowed (dev /1, E2E /2)", () => {
    for (const NODE_ENV of [undefined, "development", "test"]) {
      expect(parseServerEnv({ ...valid, NODE_ENV }).SESSION_REDIS_URL).toBe("redis://localhost:6379/1");
    }
  });
});

// Run 104 (D104.8/9, DEBT-701): session Redis through Sentinel.
const SENTINEL_NAMES = [
  "SESSION_REDIS_SENTINELS",
  "SESSION_REDIS_SENTINEL_MASTER",
  "SESSION_REDIS_SENTINEL_PASSWORD",
  "SESSION_REDIS_USERNAME",
  "SESSION_REDIS_PASSWORD",
  "SESSION_REDIS_DB",
  "SESSION_REDIS_TLS",
];

describe("session Redis Sentinel mode (D104.8/9, DEBT-701)", () => {
  // Built at run time (gitleaks): every value below is checked absent from the error and the log.
  const pw = "canary-" + "p".repeat(20);
  const { SESSION_REDIS_URL: _url, ...noUrl } = valid;
  const sentinel = {
    ...noUrl,
    SESSION_REDIS_SENTINELS: "sentinel-1.canary-host:26379, [fd00::3]:26380",
    SESSION_REDIS_SENTINEL_MASTER: "mymaster",
  };
  const { SESSION_REDIS_URL: _purl, ...prodNoUrl } = prod;
  const prodSentinel = {
    ...prodNoUrl,
    SESSION_REDIS_SENTINELS: "sentinel-1.canary-host:26379",
    SESSION_REDIS_SENTINEL_MASTER: "mymaster",
    SESSION_REDIS_USERNAME: "fea",
    SESSION_REDIS_PASSWORD: pw,
    SESSION_REDIS_TLS: "true",
  };
  const noValue = (err: Error) => {
    const out = err.message + logged.join("\n");
    expect(out).not.toContain(pw);
    expect(out).not.toContain("canary-host");
  };

  it("dev: SENTINELS + master => parsed list (IPv6 in brackets), db/TLS left unset", () => {
    const env = parseServerEnv(sentinel);
    expect(env.SESSION_REDIS_SENTINELS).toEqual([
      { host: "sentinel-1.canary-host", port: 26379 },
      { host: "fd00::3", port: 26380 },
    ]);
    expect(env.SESSION_REDIS_SENTINEL_MASTER).toBe("mymaster");
    expect(env.SESSION_REDIS_URL).toBeUndefined();
    expect(env.SESSION_REDIS_DB).toBeUndefined();
    expect(env.SESSION_REDIS_TLS).toBeUndefined();
  });

  it("dev: credentials, db and TLS are parsed", () => {
    const env = parseServerEnv({
      ...sentinel,
      SESSION_REDIS_SENTINEL_PASSWORD: pw,
      SESSION_REDIS_USERNAME: "fea",
      SESSION_REDIS_PASSWORD: pw,
      SESSION_REDIS_DB: "3",
      SESSION_REDIS_TLS: "false",
    });
    expect(env).toMatchObject({ SESSION_REDIS_DB: 3, SESSION_REDIS_TLS: false, SESSION_REDIS_USERNAME: "fea" });
  });

  it("both SESSION_REDIS_URL and SESSION_REDIS_SENTINELS => refused, naming both", () => {
    const err = errorOf({ ...sentinel, SESSION_REDIS_URL: `redis://fea:${pw}@localhost:6379/1` });
    expect(err.message).toContain("SESSION_REDIS_URL: must not be set together with SESSION_REDIS_SENTINELS");
    noValue(err);
  });

  it("neither => refused, naming both", () => {
    expect(errorOf(noUrl).message).toContain(
      "SESSION_REDIS_URL: set SESSION_REDIS_URL (standalone) or SESSION_REDIS_SENTINELS (Sentinel)",
    );
  });

  it("SENTINELS without SESSION_REDIS_SENTINEL_MASTER => refused", () => {
    const { SESSION_REDIS_SENTINEL_MASTER: _m, ...rest } = sentinel;
    expect(errorOf(rest).message).toContain("SESSION_REDIS_SENTINEL_MASTER: is required with SESSION_REDIS_SENTINELS");
  });

  it("invalid master name => refused without the value", () => {
    const err = errorOf({ ...sentinel, SESSION_REDIS_SENTINEL_MASTER: "canary-host master" });
    expect(err.message).toContain("SESSION_REDIS_SENTINEL_MASTER: has an invalid format");
    noValue(err);
  });

  it.each([`fea:${pw}@canary-host:1`, "canary-host", "canary-host:0", "canary-host:70000", "redis://canary-host:26379", "canary-host:26379,"])(
    "SENTINELS %s => refused without the value",
    (SESSION_REDIS_SENTINELS) => {
      const err = errorOf({ ...sentinel, SESSION_REDIS_SENTINELS });
      expect(err.message).toContain("SESSION_REDIS_SENTINELS: must be host:port[,host:port...]");
      noValue(err);
    },
  );

  it.each(SENTINEL_NAMES.filter((n) => n !== "SESSION_REDIS_SENTINELS"))(
    "%s set without SENTINELS (URL mode) => refused, value not echoed",
    (name) => {
      const value = name === "SESSION_REDIS_DB" ? "1" : name === "SESSION_REDIS_TLS" ? "true" : pw;
      const err = errorOf({ ...valid, [name]: value });
      expect(err.message).toContain(`${name}: is only used with SESSION_REDIS_SENTINELS`);
      noValue(err);
    },
  );

  it.each([
    ["SESSION_REDIS_DB", "-1", "must be a whole number >= 0"],
    ["SESSION_REDIS_DB", "1.5", "must be a whole number >= 0"],
    ["SESSION_REDIS_TLS", "yes", "must be true or false"],
  ])("%s=%s => refused", (name, value, msg) => {
    expect(errorOf({ ...sentinel, [name]: value }).message).toContain(`${name}: ${msg}`);
  });

  it("production: a complete Sentinel env with TLS true boots, no warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(parseServerEnv(prodSentinel).SESSION_REDIS_TLS).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it("production: TLS false boots with one fixed warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(parseServerEnv({ ...prodSentinel, SESSION_REDIS_TLS: "false" }).SESSION_REDIS_TLS).toBe(false);
    expect(warn.mock.calls).toEqual([["session Redis Sentinel without TLS: internal network only"]]);
  });

  it.each([
    ["missing username", { SESSION_REDIS_USERNAME: undefined }, "SESSION_REDIS_USERNAME: must be an ACL username other than default in production"],
    ["the default user", { SESSION_REDIS_USERNAME: "default" }, "SESSION_REDIS_USERNAME: must be an ACL username other than default in production"],
    ["missing password", { SESSION_REDIS_PASSWORD: undefined }, "SESSION_REDIS_PASSWORD: is required in production"],
    ["missing SESSION_REDIS_TLS", { SESSION_REDIS_TLS: undefined }, "SESSION_REDIS_TLS: must be set to true or false in production"],
  ])("production: %s => refused", (_label, patch, msg) => {
    const err = errorOf({ ...prodSentinel, ...patch });
    expect(err.message).toContain(msg);
    noValue(err);
  });

  it("the production rules also hold for a production build without NODE_ENV", () => {
    vi.stubEnv("PROD", true);
    try {
      expect(errorOf({ ...prodSentinel, NODE_ENV: undefined, SESSION_REDIS_USERNAME: "default" }).message).toContain(
        "SESSION_REDIS_USERNAME: must be an ACL username",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("outside production the Sentinel ACL/TLS rules do not apply", () => {
    expect(() => parseServerEnv({ ...sentinel, NODE_ENV: "development" })).not.toThrow();
  });

  it("schema errors and mode errors are listed together", () => {
    const msg = errorOf({ ...noUrl, APP_URL: "nope" }).message;
    expect(msg).toContain("APP_URL:");
    expect(msg).toContain("SESSION_REDIS_URL: set SESSION_REDIS_URL");
  });
});

describe("check:bundle name list stays in sync with the schema", () => {
  it("the regex check-bundle.mjs uses parses exactly the schema keys", () => {
    const src = readFileSync(new URL("../src/server/env.ts", import.meta.url), "utf8");
    const parsed = [...src.matchAll(/^\s{4}([A-Z][A-Z0-9_]+):/gm)].map((m) => m[1]);
    const keys = Object.keys(parseServerEnv(valid)).filter((k) => /^[A-Z]/.test(k));
    expect(parsed.sort()).toEqual([...NAMES, ...SENTINEL_NAMES].sort());
    expect(keys.sort()).toEqual([...NAMES, ...SENTINEL_NAMES].sort());
  });
});
