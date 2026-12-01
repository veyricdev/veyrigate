// @vitest-environment node
// Run 104 (D104.10, DEBT-701): the ioredis options of the session store, standalone URL or Sentinel.
import { describe, expect, it } from "vitest";
import { sessionRedisOptions } from "@/server/redis";

const FAIL_FAST = { commandTimeout: 1000, maxRetriesPerRequest: 1, enableOfflineQueue: false };
// Built at run time (gitleaks).
const pw = "canary-" + "q".repeat(20);
const sentinel = {
  SESSION_REDIS_SENTINELS: [
    { host: "s1", port: 26379 },
    { host: "s2", port: 26379 },
  ],
  SESSION_REDIS_SENTINEL_MASTER: "mymaster",
  SESSION_REDIS_SENTINEL_PASSWORD: pw,
  SESSION_REDIS_USERNAME: "fea",
  SESSION_REDIS_PASSWORD: pw,
};

describe("sessionRedisOptions", () => {
  it("URL mode: the URL + fail-fast options, nothing else", () => {
    expect(sessionRedisOptions({ SESSION_REDIS_URL: "rediss://fea@redis.example.com:6380/0" })).toStrictEqual({
      url: "rediss://fea@redis.example.com:6380/0",
      options: FAIL_FAST,
    });
  });

  it("Sentinel, TLS on: TLS to the master/replicas (enableTLSForSentinelMode) and to the sentinels", () => {
    const { url, options } = sessionRedisOptions({ ...sentinel, SESSION_REDIS_DB: 2, SESSION_REDIS_TLS: true });
    expect(url).toBeUndefined();
    expect(options).toStrictEqual({
      ...FAIL_FAST,
      sentinels: sentinel.SESSION_REDIS_SENTINELS,
      name: "mymaster",
      sentinelPassword: pw,
      username: "fea",
      password: pw,
      db: 2,
      tls: {},
      sentinelTLS: {},
      enableTLSForSentinelMode: true,
    });
    // Certificates stay verified: never rejectUnauthorized false.
    expect(JSON.stringify(options)).not.toContain("rejectUnauthorized");
  });

  it("Sentinel, TLS off (or unset): no TLS option at all, db defaults to 0", () => {
    for (const SESSION_REDIS_TLS of [false, undefined]) {
      const { options } = sessionRedisOptions({ ...sentinel, SESSION_REDIS_TLS });
      expect(options).toMatchObject({ ...FAIL_FAST, name: "mymaster", db: 0 });
      expect(options).not.toHaveProperty("tls");
      expect(options).not.toHaveProperty("sentinelTLS");
      expect(options).not.toHaveProperty("enableTLSForSentinelMode");
    }
  });

  it("neither URL nor SENTINELS => throws a fixed message", () => {
    expect(() => sessionRedisOptions({})).toThrow("SESSION_REDIS_URL or SESSION_REDIS_SENTINELS is required");
  });
});
