import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "./index.js";

const EDGE = "https://edge.example.workers.dev";
const SECRET = "s".repeat(32);
/** What the Worker sent to the app. */
let sent;

beforeEach(() => {
  sent = undefined;
  vi.stubGlobal("fetch", async (url, init) => {
    sent = new Request(url, init);
    return new Response("ok", { status: 201, headers: { "set-cookie": "session=1" } });
  });
});
afterEach(() => vi.unstubAllGlobals());

/** A sign-in request whose sender tries to choose their own address and secret. */
const forgedRequest = () => new Request(`${EDGE}/api/v1/auth/login?x=1`, {
  method: "POST",
  body: '{"email":"a"}',
  headers: {
    "cf-connecting-ip": "203.0.113.9",
    "x-edge-client-ip": "198.51.100.1",
    "x-edge-auth": "forged",
  },
});

describe("edge Worker", () => {
  it("replaces forged headers with the visitor's address and the shared secret", async () => {
    await worker.fetch(forgedRequest(), { EDGE_SHARED_SECRET: SECRET });
    expect(sent.headers.get("x-edge-client-ip")).toBe("203.0.113.9");
    expect(sent.headers.get("x-edge-auth")).toBe(SECRET);
  });

  it("removes both headers when the Worker has no secret", async () => {
    await worker.fetch(forgedRequest(), {});
    expect(sent.headers.has("x-edge-client-ip")).toBe(false);
    expect(sent.headers.has("x-edge-auth")).toBe(false);
  });

  it("keeps the method, path, body and reply", async () => {
    const reply = await worker.fetch(forgedRequest(), { EDGE_SHARED_SECRET: SECRET });
    expect(sent.method).toBe("POST");
    expect(new URL(sent.url).pathname + new URL(sent.url).search).toBe("/api/v1/auth/login?x=1");
    expect(await sent.text()).toBe('{"email":"a"}');
    expect(reply.status).toBe(201);
    expect(reply.headers.get("set-cookie")).toBe("session=1");
  });

  it("never forwards the internal deployment routes", async () => {
    const reply = await worker.fetch(new Request(`${EDGE}/internal/deployment/pause`), {});
    expect(reply.status).toBe(404);
    expect(sent).toBeUndefined();
  });
});
