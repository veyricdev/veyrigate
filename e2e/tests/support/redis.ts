import { connect } from "node:net";
import { E2E_REDIS_URL } from "../../config/env";

/**
 * Shift `authTime` of session `ref` back by `ms` in the E2E Redis db (TTL kept). Minimal RESP over
 * `node:net` (SELECT + EVAL); the Lua edits the number in place, so the stored JSON is otherwise
 * byte-identical. Returns the EVAL reply (1 = edited).
 */
export async function ageSessionAuthTime(ref: string, ms: number): Promise<number> {
  const url = new URL(E2E_REDIS_URL);
  const db = url.pathname.slice(1) || "0";
  const host = url.hostname === "localhost" ? "127.0.0.1" : url.hostname;
  const lua = [
    "local v = redis.call('GET', KEYS[1])",
    "if not v then return 0 end",
    "local n, c = string.gsub(v, '\"authTime\":(%d+)', function(t) return '\"authTime\":' .. string.format('%.0f', tonumber(t) - tonumber(ARGV[1])) end)",
    "if c ~= 1 then return -1 end",
    "redis.call('SET', KEYS[1], n, 'KEEPTTL')",
    "return 1",
  ].join("\n");
  const cmd = (parts: string[]) =>
    `*${parts.length}\r\n${parts.map((p) => `$${Buffer.byteLength(p)}\r\n${p}\r\n`).join("")}`;
  return new Promise<number>((resolve, reject) => {
    const sock = connect(Number(url.port || 6379), host);
    let buf = "";
    sock.setTimeout(5_000, () => sock.destroy(new Error("redis timeout")));
    sock.on("error", reject);
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\r\n");
      if (lines.length < 3) return;
      sock.end();
      if (lines[0] !== "+OK" || !lines[1].startsWith(":")) reject(new Error(`unexpected redis reply: ${lines[0]} ${lines[1]}`));
      else resolve(Number(lines[1].slice(1)));
    });
    sock.write(cmd(["SELECT", db]) + cmd(["EVAL", lua, "1", `sess:${ref}`, String(ms)]));
  });
}
