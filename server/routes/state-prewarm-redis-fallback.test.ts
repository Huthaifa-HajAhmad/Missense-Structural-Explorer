import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import crypto from "crypto";

/**
 * With Redis configured, one failed Redis command makes a pre-warm claim fall back to SQLite. Redis
 * then answers again. The claim must still be released by its owner, and must still keep others out:
 * otherwise it blocks pre-warming that variant for its whole lifetime (47 minutes), or lets a second
 * pre-warm start beside it.
 */
const store = new Map<string, string>();
let failNext = false;
vi.mock("ioredis", () => ({
  default: class FakeRedis {
    on() { return this; }
    async subscribe() {}
    async set(key: string, value: string) {
      if (failNext) { failNext = false; throw new Error("Command timed out"); }
      if (store.has(key)) return null;
      store.set(key, value);
      return "OK";
    }
    async get(key: string) { return store.get(key) ?? null; }
    async del(key: string) { return store.delete(key) ? 1 : 0; }
    async eval(_script: string, _n: number, key: string, token: string) {
      if (store.get(key) !== token) return 0;
      store.delete(key);
      return 1;
    }
  },
}));

let registry: typeof import("./state.ts").inFlightPrewarms;
let redactRedisUrl: typeof import("../services/infra/prewarm-claims.ts").redactRedisUrl;

beforeAll(async () => {
  vi.stubEnv("REDIS_URL", "redis://:top-secret-password@fake:6379/2?token=leak");
  vi.stubEnv("SHARED_STATE_DB_PATH", ":memory:");
  vi.resetModules();
  registry = (await import("./state.ts")).inFlightPrewarms;
  redactRedisUrl = (await import("../services/infra/prewarm-claims.ts")).redactRedisUrl;
});

afterAll(() => vi.unstubAllEnvs());

describe("a pre-warm claim made while Redis failed once", () => {
  it("keeps others out and is released by its owner once Redis answers again, without logging Redis credentials", async () => {
    const logSpy = vi.spyOn(console, "log");
    try {
      const key = `K_${crypto.randomUUID()}`;
      failNext = true;
      expect(await registry.add(key, "owner")).toBe(true); // stored in SQLite
      expect(await registry.add(key, "someone-else")).toBe(false);

      expect(await registry.delete(key, "owner")).toBe(true);
      expect(await registry.add(key, "next")).toBe(true);
      await registry.delete(key, "next");

      const redisLines = logSpy.mock.calls.map((args) => args.join(" ")).filter((line) => line.includes("[Redis]"));
      expect(redisLines.length).toBeGreaterThan(0);
      for (const line of redisLines) {
        expect(line).not.toContain("top-secret-password");
        expect(line).not.toContain("token=leak");
        expect(line).toContain("redis://***@fake:6379/2");
      }
    } finally {
      logSpy.mockRestore();
    }
  });

  it("redacts userinfo and query parameters across Redis URL shapes and fails safe on invalid URLs", () => {
    expect(redactRedisUrl("redis://localhost:6379")).toBe("redis://localhost:6379");
    expect(redactRedisUrl("redis://localhost:6379/0")).toBe("redis://localhost:6379/0");
    expect(redactRedisUrl("redis://:s3cr3t@redis.internal:6379/1")).toBe("redis://***@redis.internal:6379/1");
    expect(redactRedisUrl("rediss://default:s3cr3t@upstash.io:6379?token=xyz")).toBe("rediss://***@upstash.io:6379");
    expect(redactRedisUrl("rediss://acl_token_only@cache.example.org:6380")).toBe("rediss://***@cache.example.org:6380");
    expect(redactRedisUrl("not-a-valid-url-with-secret")).toBe("[unparseable REDIS_URL]");
  });
});
