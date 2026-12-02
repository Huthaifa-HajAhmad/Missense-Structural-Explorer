import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { requestLogger } from "./middleware.ts";

it.each(["remote-submissions", "foldx-job", "pocket-job", "biophysics/pocket-job"])("redacts %s identifiers including unmatched routes", route => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const res = Object.assign(new EventEmitter(), { setHeader() {}, statusCode: 404 });
  requestLogger({ headers: {}, originalUrl: "/api/v1/" + route + "/private-result?token=private-query", method: "GET" } as never, res as never, () => {});
  res.emit("finish");
  const output = String(log.mock.calls[0][0]);
  log.mockRestore();
  expect(output).not.toContain("private-result");
  expect(output).not.toContain("private-query");
});
