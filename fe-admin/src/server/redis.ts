import "@tanstack/react-start/server-only";
import { Redis, type RedisOptions } from "ioredis";

/** The session Redis part of the validated server env: exactly one of URL / SENTINELS is set (D104.8). */
export interface SessionRedisEnv {
  SESSION_REDIS_URL?: string;
  SESSION_REDIS_SENTINELS?: Array<{ host: string; port: number }>;
  SESSION_REDIS_SENTINEL_MASTER?: string;
  SESSION_REDIS_SENTINEL_PASSWORD?: string;
  SESSION_REDIS_USERNAME?: string;
  SESSION_REDIS_PASSWORD?: string;
  SESSION_REDIS_DB?: number;
  SESSION_REDIS_TLS?: boolean;
}

// Q-42.1: fail fast instead of queueing. A command that cannot be sent or answered within 1 s rejects,
// so a Redis outage (or a Sentinel failover in progress) becomes a 503 page, never a hung request.
const FAIL_FAST = { commandTimeout: 1000, maxRetriesPerRequest: 1, enableOfflineQueue: false } as const;

/** ioredis arguments for the session store: a standalone URL, or Sentinel mode (D104.10, DEBT-701). */
export function sessionRedisOptions(env: SessionRedisEnv): { url?: string; options: RedisOptions } {
  if (env.SESSION_REDIS_SENTINELS) {
    return {
      options: {
        ...FAIL_FAST,
        sentinels: env.SESSION_REDIS_SENTINELS,
        name: env.SESSION_REDIS_SENTINEL_MASTER,
        sentinelPassword: env.SESSION_REDIS_SENTINEL_PASSWORD,
        username: env.SESSION_REDIS_USERNAME,
        password: env.SESSION_REDIS_PASSWORD,
        db: env.SESSION_REDIS_DB ?? 0,
        // ioredis 6 SentinelConnector: `tls` reaches the master/replica only with
        // `enableTLSForSentinelMode`; `sentinelTLS` is for the sentinels. Certificates are always
        // verified (a private CA goes in NODE_EXTRA_CA_CERTS).
        ...(env.SESSION_REDIS_TLS ? { tls: {}, sentinelTLS: {}, enableTLSForSentinelMode: true } : {}),
      },
    };
  }
  if (!env.SESSION_REDIS_URL) throw new Error("session Redis: SESSION_REDIS_URL or SESSION_REDIS_SENTINELS is required");
  return { url: env.SESSION_REDIS_URL, options: { ...FAIL_FAST } };
}

/** Session Redis client (Q-42.1), built from `sessionRedisOptions`. */
export function createSessionRedis(env: SessionRedisEnv): Redis {
  const { url, options } = sessionRedisOptions(env);
  return url ? new Redis(url, options) : new Redis(options);
}
