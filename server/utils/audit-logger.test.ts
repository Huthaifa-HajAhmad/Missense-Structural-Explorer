import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuditLogger } from "./audit-logger.ts";

let dir: string;
let savedPath: string | undefined;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "mse-audit-logger-"));
  savedPath = process.env.AUDIT_LOG_PATH;
  process.env.AUDIT_LOG_PATH = path.join(dir, "audit.jsonl");
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (savedPath === undefined) delete process.env.AUDIT_LOG_PATH;
  else process.env.AUDIT_LOG_PATH = savedPath;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("AuditLogger daily per-process files", () => {
  it("writes to a UTC-day and process file beside resolveAuditLogPath() and appends on the same day", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-12-23T10:00:00.000Z"));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    await AuditLogger.log("FIRST_EVENT", { jobId: "123456789012" });
    await AuditLogger.log("SECOND_EVENT", { variant: "V600E" });

    const files = fs.readdirSync(dir).sort();
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^audit-2026-12-23-.+\.jsonl$/);
    expect(files[0]).not.toBe("audit.jsonl");

    const lines = fs.readFileSync(path.join(dir, files[0]), "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]).action).toBe("FIRST_EVENT");
    expect(JSON.parse(lines[0]).jobId).toBe("123456789012");
    expect(JSON.parse(lines[1]).action).toBe("SECOND_EVENT");
    logSpy.mockRestore();
  });

  it("switches to a new file on the next UTC day", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    vi.setSystemTime(Date.parse("2026-12-23T23:59:59.000Z"));
    await AuditLogger.log("DAY_ONE", {});
    vi.setSystemTime(Date.parse("2026-12-24T00:00:01.000Z"));
    await AuditLogger.log("DAY_TWO", {});

    const files = fs.readdirSync(dir).sort();
    expect(files).toHaveLength(2);
    expect(files[0]).toMatch(/^audit-2026-12-23-.+\.jsonl$/);
    expect(files[1]).toMatch(/^audit-2026-12-24-.+\.jsonl$/);
    logSpy.mockRestore();
  });

  it("deletes whole daily files older than maxAgeDays and legacy files by mtime without rewriting or renaming", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-12-23T12:00:00.000Z"));
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;

    // Daily files: 2026-11-22 ends at 2026-11-23T00:00Z (> 30d old) -> delete.
    // 2026-11-23 ends at 2026-11-24T00:00Z (still overlaps 30d window) -> keep.
    fs.writeFileSync(path.join(dir, "audit-2026-11-22-hostA-1.jsonl"), "{}\n");
    fs.writeFileSync(path.join(dir, "audit-2026-11-23-hostA-1.jsonl"), "{}\n");
    fs.writeFileSync(path.join(dir, "audit-2026-12-22-hostB-2.jsonl"), "{}\n");
    // Invalid date or unrelated file -> leave alone.
    fs.writeFileSync(path.join(dir, "audit-2026-02-31-hostA-1.jsonl"), "{}\n");
    fs.writeFileSync(path.join(dir, "notes.txt"), "keep\n");

    // Legacy files: deleted only once mtime is strictly past maxAgeDays.
    const legacyOld = path.join(dir, "audit.jsonl");
    const legacyNew = path.join(dir, "audit.1.jsonl");
    fs.writeFileSync(legacyOld, "{}\n");
    fs.writeFileSync(legacyNew, "{}\n");
    fs.utimesSync(legacyOld, new Date(now - 31 * dayMs), new Date(now - 31 * dayMs));
    fs.utimesSync(legacyNew, new Date(now - 5 * dayMs), new Date(now - 5 * dayMs));

    const renameSpy = vi.spyOn(fs.promises, "rename");
    const writeSpy = vi.spyOn(fs.promises, "writeFile");

    const deleted = await AuditLogger.purgeExpiredLogs(30);
    expect(deleted).toBe(2);
    expect(renameSpy).not.toHaveBeenCalled();
    expect(writeSpy).not.toHaveBeenCalled();

    expect(fs.readdirSync(dir).sort()).toEqual([
      "audit-2026-02-31-hostA-1.jsonl",
      "audit-2026-11-23-hostA-1.jsonl",
      "audit-2026-12-22-hostB-2.jsonl",
      "audit.1.jsonl",
      "notes.txt",
    ]);
  });
});
