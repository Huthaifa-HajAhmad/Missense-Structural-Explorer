import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { EventEmitter } from "node:events";

const mocks = vi.hoisted(() => ({
  state: { backend: "sqlite", paused: true, activeJobs: 0 },
  persist: vi.fn(),
  tasks: [] as unknown[],
}));
vi.mock("./services/infra/biophysical-queue.ts", () => ({ BiophysicalJobQueue: { onJobUpdate: vi.fn(), getInstance: () => ({
  getDeploymentState: () => mocks.state,
  pauseProcessing: () => { mocks.state.paused = true; },
  resumeProcessing: () => { mocks.state.paused = false; },
}) } }));
vi.mock("./deployment-role.ts", () => ({ persistDeploymentRole: mocks.persist }));
vi.mock("./routes/state.ts", () => ({ activeBackgroundTasks: mocks.tasks }));
import { installDeploymentControl } from "./deployment-control.ts";

describe("deployment control", () => {
  let server: Server;
  let origin: string;
  beforeEach(async () => {
    mocks.state.paused = true;
    mocks.persist.mockReset();
    const app = express();
    installDeploymentControl(app);
    app.get("/stream", (_req, res) => { res.write("chunk"); });
    app.get("/done", (_req, res) => { res.send("done"); });
    server = await new Promise<Server>(resolve => { const listening = app.listen(0, "127.0.0.1", () => resolve(listening)); });
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  it("counts a live stream until disconnect, and counts finish/close only once", async () => {
    await fetch(`${origin}/done`);
    const controller = new AbortController();
    await fetch(`${origin}/stream`, { signal: controller.signal });
    const status = async () => (await fetch(`${origin}/internal/deployment/`)).json();
    expect((await status()).activeRequests).toBe(1);
    controller.abort();
    await vi.waitFor(async () => expect((await status()).activeRequests).toBe(0));
  });

  it("persists worker ownership before enabling processing", async () => {
    const response = await fetch(`${origin}/internal/deployment/resume`, { method: "POST" });
    expect((await response.json()).paused).toBe(false);
    expect(mocks.persist).toHaveBeenCalledWith(false);
  });

  it("does not change ownership when persistence fails", async () => {
    mocks.persist.mockImplementationOnce(() => { throw new Error("disk full"); });
    const response = await fetch(`${origin}/internal/deployment/resume`, { method: "POST" });
    expect(response.status).toBe(503);
    expect(mocks.state.paused).toBe(true);
  });

  it("rejects browser-origin controls even from a loopback peer", async () => {
    const headersList: Record<string, string>[] = [
      { Origin: "https://example.com" },
      { "Sec-Fetch-Site": "cross-site" },
    ];
    for (const headers of headersList) {
      const response = await fetch(`${origin}/internal/deployment/resume`, { method: "POST", headers });
      expect(response.status).toBe(404);
    }
    expect(mocks.state.paused).toBe(true);
    expect(mocks.persist).not.toHaveBeenCalled();
  });

  it("rejects proxy peers even when they forge loopback forwarding headers", async () => {
    const handlers: any[] = [];
    installDeploymentControl({ use: (...args: any[]) => handlers.push(args.at(-1)) } as any);
    const response = Object.assign(new EventEmitter(), { sendStatus: vi.fn(), setHeader: vi.fn() });
    await handlers[1]({ socket: { remoteAddress: "172.18.0.3" }, headers: { "x-forwarded-for": "127.0.0.1" } }, response);
    expect(response.sendStatus).toHaveBeenCalledWith(404);
    expect(mocks.persist).not.toHaveBeenCalled();
  });

  // 2026-12-27 (#364): the pause used to call `closeJobEventStreams()`, because `GET /jobs/events`
  // could hold a socket for five minutes. That endpoint is gone, so the pause now closes nothing and
  // the handover simply waits for in-flight requests to end. This test pins that: a request still
  // open when the pause arrives keeps being counted, so the rollout does not switch over on top of it.
  it("leaves an in-flight request counted after /pause, so the handover waits for it", async () => {
    // Start from running, or "it paused" would be true before the request was even made.
    mocks.state.paused = false;
    const controller = new AbortController();
    await fetch(`${origin}/stream`, { signal: controller.signal });
    const status = async () => (await fetch(`${origin}/internal/deployment/`)).json();
    expect((await status()).activeRequests).toBe(1);

    const pauseRes = await fetch(`${origin}/internal/deployment/pause`, { method: "POST" });
    expect(pauseRes.status).toBe(200);
    // The pause has to do its own job as well as not closing anything.
    expect((await pauseRes.json()).paused, "the queue stopped taking work").toBe(true);
    expect(mocks.persist, "and the role was written to disk first").toHaveBeenCalledWith(true);
    expect((await status()).activeRequests, "while the open request is still counted").toBe(1);

    controller.abort();
    await vi.waitFor(async () => expect((await status()).activeRequests).toBe(0));
  });

  it("sets security headers and removes X-Powered-By on /internal/deployment replies (#359)", async () => {
    const checkHeaders = (res: Response, label: string) => {
      expect(res.headers.get("x-powered-by"), `${label} x-powered-by`).toBeNull();
      expect(res.headers.get("strict-transport-security"), `${label} HSTS`).toBe("max-age=31536000; includeSubDomains; preload");
      expect(res.headers.get("x-content-type-options"), `${label} nosniff`).toBe("nosniff");
      expect(res.headers.get("x-frame-options"), `${label} x-frame-options`).toBe("SAMEORIGIN");
      expect(res.headers.get("x-xss-protection"), `${label} x-xss-protection`).toBe("0");
      expect(res.headers.get("referrer-policy"), `${label} referrer-policy`).toBe("no-referrer");
      expect(res.headers.get("cross-origin-opener-policy"), `${label} coop`).toBe("same-origin");
      expect(res.headers.get("cross-origin-resource-policy"), `${label} corp`).toBe("same-origin");
      expect(res.headers.get("content-security-policy"), `${label} csp`).toBe("default-src 'none'; frame-ancestors 'none'");
    };

    checkHeaders(await fetch(`${origin}/internal/deployment/`), "200 status");
    checkHeaders(await fetch(`${origin}/internal/deployment/unknown`), "404 unknown");
    checkHeaders(await fetch(`${origin}/internal/deployment/`, { headers: { Origin: "https://example.com" } }), "404 foreign origin");
    mocks.persist.mockImplementationOnce(() => { throw new Error("disk full"); });
    checkHeaders(await fetch(`${origin}/internal/deployment/resume`, { method: "POST" }), "503 failure");
  });
});
