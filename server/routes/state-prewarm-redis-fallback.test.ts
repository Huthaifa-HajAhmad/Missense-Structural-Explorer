import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import crypto from "crypto";

/**
 * With Redis configured, one failed Redis command makes a pre-warm claim fall back to SQLite. Redis
 * then answers again. The claim must still be released by its owner, and must still keep others out:
 * otherwise it blocks pre-warming that variant for its whole lifetime (47 minutes), or lets a second
 * pre-warm start beside it.
 */
const store = new Map<string, string>();
let failNext = false;
let failNextConstruction = false;
let loseConnection = false;
const clients: Array<{ emit: (event: string, err?: Error) => void; disconnect: ReturnType<typeof vi.fn> }> = [];
vi.mock("ioredis", () => ({
  default: class FakeRedis {
    private listeners = new Map<string, (err?: Error) => void>();
    disconnect = vi.fn();
    constructor() {
      if (failNextConstruction) { failNextConstruction = false; throw new Error("Out of sockets"); }
      clients.push(this);
    }
    on(event: string, listener: (err?: Error) => void) { this.listeners.set(event, listener); return this; }
    emit(event: string, err?: Error) { this.listeners.get(event)?.(err); }
    async quit() {}
    async subscribe() {}
    async set(key: string, value: string) {
      if (failNext) { failNext = false; throw new Error("Command timed out"); }
      if (loseConnection) { this.emit("error", new Error("connect ECONNREFUSED")); throw new Error("Connection is closed."); }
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
let closeStateStores: typeof import("./state.ts").closeStateStores;
let redactRedisUrl: typeof import("../services/infra/prewarm-claims.ts").redactRedisUrl;

beforeAll(async () => {
  vi.stubEnv("REDIS_URL", "redis://:top-secret-password@fake:6379/2?token=leak");
  vi.stubEnv("SHARED_STATE_DB_PATH", ":memory:");
  vi.resetModules();
  ({ inFlightPrewarms: registry, closeStateStores } = await import("./state.ts"));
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

describe("a Redis client that could not start or lost its connection", () => {
  beforeEach(async () => {
    await closeStateStores();
    clients.length = 0;
    store.clear();
  });
  afterEach(() => vi.restoreAllMocks());

  it("is created again on the next call when its construction failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    failNextConstruction = true;
    expect(await registry.add("CONSTRUCT_A", "owner")).toBe(true); // kept in SQLite
    expect(clients).toHaveLength(0);

    expect(await registry.add("CONSTRUCT_B", "owner")).toBe(true);
    expect(clients).toHaveLength(1);
    expect(store.has("prewarm:CONSTRUCT_B")).toBe(true);
  });

  it("is closed and replaced after a connection error, and a repeated error is logged once", async () => {
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    for (let attempt = 0; attempt < 3; attempt++) {
      await registry.has("ERROR_KEY");
      expect(clients).toHaveLength(attempt + 1);
      clients[attempt].emit("error", new Error("connect ECONNREFUSED"));
      expect(clients[attempt].disconnect).toHaveBeenCalledTimes(1);
    }
    expect(warnings).toHaveBeenCalledTimes(1);
    expect(logs).toHaveBeenCalledTimes(1);

    // A connection that works ends the outage, so the next failure is news again.
    await registry.has("ERROR_KEY");
    clients[3].emit("ready");
    clients[3].emit("error", new Error("connect ECONNREFUSED"));
    expect(warnings).toHaveBeenCalledTimes(2);
  });

  it("does not log every command that a lost connection, already reported, took down with it", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    loseConnection = true;
    try {
      expect(await registry.add("LOST_A", "owner")).toBe(true); // kept in SQLite
      expect(await registry.add("LOST_B", "owner")).toBe(true);
    } finally {
      loseConnection = false;
    }
    expect(warnings).toHaveBeenCalledTimes(1);
    expect(errors).not.toHaveBeenCalled();

    // The connection is up and one command fails on its own: that is still reported.
    failNext = true;
    await registry.add("LOST_C", "owner");
    expect(errors).toHaveBeenCalledTimes(1);
  });

  it("is replaced when the server closes the connection without an error", async () => {
    await registry.has("END_KEY");
    clients[0].emit("end");
    await registry.has("END_KEY");
    expect(clients).toHaveLength(2);
  });
});
