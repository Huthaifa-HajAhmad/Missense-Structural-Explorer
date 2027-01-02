import { describe, it, expect, vi, beforeEach } from "vitest";
import https from "node:https";
import { EventEmitter } from "node:events";
import {
  getUniqueChainsFromPdb,
  httpGetWithBody,
  submitDdmutPpiJob,
  pollDdmutPpiJob,
  evaluateDdmutPpi,
  clearDdmutPpiCache
} from "./ddmut-ppi.ts";

const SAMPLE_SINGLE_CHAIN_PDB = `
ATOM      1  N   ALA A   1      11.100  12.200  13.300  1.00 20.00           N
ATOM      2  CA  ALA A   1      12.100  13.200  14.300  1.00 20.00           C
TER
END
`.trim();

const SAMPLE_MULTI_CHAIN_PDB = `
ATOM      1  N   ALA A   1      11.100  12.200  13.300  1.00 20.00           N
ATOM      2  CA  ALA A   1      12.100  13.200  14.300  1.00 20.00           C
TER
ATOM      3  N   ASP B   1      25.100  26.200  27.300  1.00 20.00           N
ATOM      4  CA  ASP B   1      26.100  27.200  28.300  1.00 20.00           C
HETATM    5  MG   MG B   2      30.000  31.000  32.000  1.00 20.00          MG
TER
END
`.trim();

describe("DDMut-PPI Service Unit Tests", () => {
  beforeEach(() => {
    clearDdmutPpiCache();
    vi.restoreAllMocks();
  });

  describe("PDB Chain Extraction", () => {
    it("extracts single chain accurately", () => {
      const chains = getUniqueChainsFromPdb(SAMPLE_SINGLE_CHAIN_PDB);
      expect(chains).toEqual(["A"]);
    });

    it("extracts multiple distinct chains from ATOM and HETATM records", () => {
      const chains = getUniqueChainsFromPdb(SAMPLE_MULTI_CHAIN_PDB);
      expect(chains).toEqual(["A", "B"]);
    });

    it("returns empty array for empty or header-only PDB", () => {
      const chains = getUniqueChainsFromPdb("REMARK 220\nTITLE TEST PDB");
      expect(chains).toEqual([]);
    });
  });

  describe("submitDdmutPpiJob", () => {
    it("rejects single-chain structure without submitting to network", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const jobId = await submitDdmutPpiJob(SAMPLE_SINGLE_CHAIN_PDB, "A", "A1V");
      expect(jobId).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("submits multi-chain structure and returns job ID", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ job_id: "17901962000000001" })
      } as any);

      const jobId = await submitDdmutPpiJob(SAMPLE_MULTI_CHAIN_PDB, "A", "A1V");
      expect(jobId).toBe("17901962000000001");
    });

    it("returns null when upstream responds with error object", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ error: "Residue out of bounds" })
      } as any);

      const jobId = await submitDdmutPpiJob(SAMPLE_MULTI_CHAIN_PDB, "A", "A999V");
      expect(jobId).toBeNull();
    });

    it("returns null when network throws an error", async () => {
      vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network connection reset"));

      const jobId = await submitDdmutPpiJob(SAMPLE_MULTI_CHAIN_PDB, "A", "A1V");
      expect(jobId).toBeNull();
    });
  });

  describe("pollDdmutPpiJob", () => {
    it("handles DONE status with prediction and interface distance", async () => {
      const mockReq = new EventEmitter() as any;
      mockReq.write = vi.fn();
      mockReq.end = vi.fn();
      mockReq.destroy = vi.fn();

      vi.spyOn(https, "request").mockImplementation((url: any, options: any, callback: any) => {
        expect(options.method).toBe("GET");
        const mockRes = new EventEmitter() as any;
        mockRes.statusCode = 200;
        mockRes.setEncoding = vi.fn();

        process.nextTick(() => {
          callback(mockRes);
          mockRes.emit("data", JSON.stringify({
            status: "DONE",
            job_id: "17901962000000001",
            prediction: "-1.85",
            distance_to_interface: "3.24",
            results_page: "https://biosig.lab.uq.edu.au/ddmut_ppi/results/17901962000000001"
          }));
          mockRes.emit("end");
        });

        return mockReq;
      });

      const res = await pollDdmutPpiJob("17901962000000001");
      expect(res).toEqual({
        status: "DONE",
        ddgBind: -1.85,
        distanceToInterface: 3.24,
        resultsPage: "https://biosig.lab.uq.edu.au/ddmut_ppi/results/17901962000000001"
      });
    });

    it("handles RUNNING status cleanly", async () => {
      const mockReq = new EventEmitter() as any;
      mockReq.write = vi.fn();
      mockReq.end = vi.fn();
      mockReq.destroy = vi.fn();

      vi.spyOn(https, "request").mockImplementation((url: any, options: any, callback: any) => {
        const mockRes = new EventEmitter() as any;
        mockRes.statusCode = 200;
        mockRes.setEncoding = vi.fn();

        process.nextTick(() => {
          callback(mockRes);
          mockRes.emit("data", JSON.stringify({
            status: "RUNNING",
            job_id: "17901962000000001"
          }));
          mockRes.emit("end");
        });

        return mockReq;
      });

      const res = await pollDdmutPpiJob("17901962000000001");
      expect(res).toEqual({
        status: "RUNNING",
        ddgBind: null,
        distanceToInterface: null
      });
    });

    it("handles explicit ERROR status without falsely marking RUNNING", async () => {
      const mockReq = new EventEmitter() as any;
      mockReq.write = vi.fn();
      mockReq.end = vi.fn();
      mockReq.destroy = vi.fn();

      vi.spyOn(https, "request").mockImplementation((url: any, options: any, callback: any) => {
        const mockRes = new EventEmitter() as any;
        mockRes.statusCode = 200;
        mockRes.setEncoding = vi.fn();

        process.nextTick(() => {
          callback(mockRes);
          mockRes.emit("data", JSON.stringify({
            status: "ERROR",
            job_id: "17901962000000001",
            error: "Residue not located at interaction interface"
          }));
          mockRes.emit("end");
        });

        return mockReq;
      });

      const res = await pollDdmutPpiJob("17901962000000001");
      expect(res).toEqual({
        status: "ERROR",
        ddgBind: null,
        distanceToInterface: null
      });
    });
  });

  describe("evaluateDdmutPpi", () => {
    it("submits, polls, and caches completed calculation", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ job_id: "17901962000000001" })
      } as any);

      // Mock poll via https.request
      const mockReq = new EventEmitter() as any;
      mockReq.write = vi.fn();
      mockReq.end = vi.fn();
      mockReq.destroy = vi.fn();

      const pollSpy = vi.spyOn(https, "request").mockImplementation((url: any, options: any, callback: any) => {
        const mockRes = new EventEmitter() as any;
        mockRes.statusCode = 200;
        mockRes.setEncoding = vi.fn();

        process.nextTick(() => {
          callback(mockRes);
          mockRes.emit("data", JSON.stringify({
            status: "DONE",
            prediction: "1.45",
            distance_to_interface: "2.10",
            results_page: "https://biosig.lab.uq.edu.au/ddmut_ppi/results/17901962000000001"
          }));
          mockRes.emit("end");
        });

        return mockReq;
      });

      const result = await evaluateDdmutPpi(SAMPLE_MULTI_CHAIN_PDB, "A", "A1V", 5000, undefined, 50);
      // The value is passed through in DDMut-PPI's own sign convention (ΔΔG ≤ 0 is weaker binding,
      // Zhou et al. NAR 2024) with no class attached: the authors publish no cut-points.
      expect(result.status).toBe("done");
      if (result.status !== "done") throw new Error("expected a value");
      expect(result.result.ddgBind).toBe(1.45);
      expect(result.result.distanceToInterface).toBe(2.10);
      expect(result.result).not.toHaveProperty("classification");

      // Verify second call is served from cache without submitting or polling
      fetchSpy.mockClear();
      pollSpy.mockClear();
      const cachedResult = await evaluateDdmutPpi(SAMPLE_MULTI_CHAIN_PDB, "A", "A1V", 5000, undefined, 50);
      expect(cachedResult).toEqual(result);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(pollSpy).not.toHaveBeenCalled();
    });

    it("resumes polling existing job ID across request budgets instead of duplicate submissions", async () => {
      let submitCallCount = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        submitCallCount++;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ job_id: "17901962000000002" })
        } as any;
      });

      // First run: budget expires while job is RUNNING
      const mockReq1 = new EventEmitter() as any;
      mockReq1.write = vi.fn();
      mockReq1.end = vi.fn();
      mockReq1.destroy = vi.fn();

      vi.spyOn(https, "request").mockImplementation((url: any, options: any, callback: any) => {
        const mockRes = new EventEmitter() as any;
        mockRes.statusCode = 200;
        mockRes.setEncoding = vi.fn();

        process.nextTick(() => {
          callback(mockRes);
          mockRes.emit("data", JSON.stringify({
            status: "RUNNING",
            job_id: "17901962000000002"
          }));
          mockRes.emit("end");
        });

        return mockReq1;
      });

      // Run with short maxWaitMs (120ms with 50ms interval => polls twice then times out)
      const firstRun = await evaluateDdmutPpi(SAMPLE_MULTI_CHAIN_PDB, "A", "A1V", 120, undefined, 50);
      expect(firstRun).toEqual({ status: "running" });
      expect(submitCallCount).toBe(1);

      // Second run: should NOT submit again; should resume polling the existing job
      const mockReq2 = new EventEmitter() as any;
      mockReq2.write = vi.fn();
      mockReq2.end = vi.fn();
      mockReq2.destroy = vi.fn();

      vi.spyOn(https, "request").mockImplementation((url: any, options: any, callback: any) => {
        const mockRes = new EventEmitter() as any;
        mockRes.statusCode = 200;
        mockRes.setEncoding = vi.fn();

        process.nextTick(() => {
          callback(mockRes);
          mockRes.emit("data", JSON.stringify({
            status: "DONE",
            prediction: "0.72",
            distance_to_interface: "4.50"
          }));
          mockRes.emit("end");
        });

        return mockReq2;
      });

      const secondRun = await evaluateDdmutPpi(SAMPLE_MULTI_CHAIN_PDB, "A", "A1V", 5000, undefined, 50);
      expect(secondRun.status).toBe("done");
      expect(secondRun.status === "done" && secondRun.result.ddgBind).toBe(0.72);
      // Key assertion: submitDdmutPpiJob was NOT called a second time!
      expect(submitCallCount).toBe(1);
    });

    it("polls immediately (~0 ms) on a resumed pending job when >= pollIntervalMs has elapsed", async () => {
      let submitCallCount = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        submitCallCount++;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ job_id: "17901962000000011" })
        } as any;
      });

      let pollStatus: "RUNNING" | "DONE" = "RUNNING";
      vi.spyOn(https, "request").mockImplementation((_url: any, _options: any, callback: any) => {
        const mockReq = new EventEmitter() as any;
        mockReq.write = vi.fn();
        mockReq.end = vi.fn();
        mockReq.destroy = vi.fn();

        const mockRes = new EventEmitter() as any;
        mockRes.statusCode = 200;
        mockRes.setEncoding = vi.fn();

        process.nextTick(() => {
          callback(mockRes);
          mockRes.emit("data", JSON.stringify(
            pollStatus === "RUNNING"
              ? { status: "RUNNING", job_id: "17901962000000011" }
              : { status: "DONE", prediction: "-1.85", distance_to_interface: "3.10" }
          ));
          mockRes.emit("end");
        });

        return mockReq;
      });

      const firstRun = await evaluateDdmutPpi(SAMPLE_MULTI_CHAIN_PDB, "A", "A1V", 70, undefined, 40);
      expect(firstRun).toEqual({ status: "running" });
      expect(submitCallCount).toBe(1);

      await new Promise((r) => setTimeout(r, 320));
      pollStatus = "DONE";

      const t0 = performance.now();
      const resumed = await evaluateDdmutPpi(SAMPLE_MULTI_CHAIN_PDB, "A", "A1V", 5000, undefined, 300);
      const elapsedMs = performance.now() - t0;

      expect(resumed.status).toBe("done");
      expect(submitCallCount).toBe(1);
      expect(elapsedMs).toBeLessThan(100);
    });

    it("enforces remaining pollIntervalMs cooldown on rapid sequential retry and skips polls that exceed maxWaitMs", async () => {
      let submitCallCount = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        submitCallCount++;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ job_id: "17901962000000022" })
        } as any;
      });

      let pollCount = 0;
      let pollStatus: "RUNNING" | "DONE" = "RUNNING";
      vi.spyOn(https, "request").mockImplementation((_url: any, _options: any, callback: any) => {
        pollCount++;
        const mockReq = new EventEmitter() as any;
        mockReq.write = vi.fn();
        mockReq.end = vi.fn();
        mockReq.destroy = vi.fn();

        const mockRes = new EventEmitter() as any;
        mockRes.statusCode = 200;
        mockRes.setEncoding = vi.fn();

        process.nextTick(() => {
          callback(mockRes);
          mockRes.emit("data", JSON.stringify(
            pollStatus === "RUNNING"
              ? { status: "RUNNING", job_id: "17901962000000022" }
              : { status: "DONE", prediction: "0.95", distance_to_interface: "2.50" }
          ));
          mockRes.emit("end");
        });

        return mockReq;
      });

      const firstRun = await evaluateDdmutPpi(SAMPLE_MULTI_CHAIN_PDB, "A", "A1V", 30, undefined, 240);
      expect(firstRun).toEqual({ status: "running" });
      expect(pollCount).toBe(0);

      await new Promise((r) => setTimeout(r, 100));
      pollStatus = "DONE";

      const t0 = performance.now();
      const secondRun = await evaluateDdmutPpi(SAMPLE_MULTI_CHAIN_PDB, "A", "A1V", 5000, undefined, 240);
      const call2Elapsed = performance.now() - t0;

      expect(secondRun.status).toBe("done");
      expect(submitCallCount).toBe(1);
      expect(pollCount).toBe(1);
      expect(call2Elapsed).toBeGreaterThanOrEqual(100);
    });

    it("returns running immediately on a pre-aborted signal with 0 upstream requests or signal listeners", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const pollSpy = vi.spyOn(https, "request");
      const controller = new AbortController();
      controller.abort();
      const addListenerSpy = vi.spyOn(controller.signal, "addEventListener");

      const result = await evaluateDdmutPpi(SAMPLE_MULTI_CHAIN_PDB, "A", "A1V", 5000, controller.signal, 50);

      expect(result).toEqual({ status: "running" });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(pollSpy).not.toHaveBeenCalled();
      expect(addListenerSpy).not.toHaveBeenCalled();
    });

    it("persists jobId in pendingPpiJobs when the sole caller aborts mid-submit and leaves 0 orphan polls or timers", async () => {
      // The submission stays open until the test answers it, so "the abort does not wait for the
      // server" is checked by the order of events and not by a time limit.
      let submitCount = 0;
      let answerSubmission: () => void = () => {};
      const submissionStarted = new Promise<void>((started) => {
        vi.spyOn(globalThis, "fetch").mockImplementation((_url: any, init: any) => {
          submitCount++;
          started();
          return new Promise((resolve, reject) => {
            answerSubmission = () => resolve({
              ok: true,
              status: 200,
              text: async () => JSON.stringify({ job_id: "17901962000000044" })
            } as any);
            init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
          });
        });
      });

      const pollSpy = vi.spyOn(https, "request").mockImplementation((_url: any, _options: any, callback: any) => {
        const mockReq = new EventEmitter() as any;
        mockReq.write = vi.fn();
        mockReq.end = vi.fn();
        mockReq.destroy = vi.fn();

        const mockRes = new EventEmitter() as any;
        mockRes.statusCode = 200;
        mockRes.setEncoding = vi.fn();

        process.nextTick(() => {
          callback(mockRes);
          mockRes.emit("data", JSON.stringify({
            status: "DONE",
            prediction: "-0.95",
            distance_to_interface: "2.80"
          }));
          mockRes.emit("end");
        });

        return mockReq;
      });

      const controller = new AbortController();
      const p1 = evaluateDdmutPpi(SAMPLE_MULTI_CHAIN_PDB, "A", "A1V", 5000, controller.signal, 50);
      await submissionStarted;
      controller.abort();
      // The submission is still unanswered here: a caller that waited for it would never settle.
      expect(await p1).toEqual({ status: "running" });

      answerSubmission();
      await new Promise((r) => setTimeout(r, 130));
      expect(pollSpy).not.toHaveBeenCalled();

      const r2 = await evaluateDdmutPpi(SAMPLE_MULTI_CHAIN_PDB, "A", "A1V", 5000, undefined, 50);
      expect(r2.status).toBe("done");
      expect(submitCount).toBe(1);
      expect(pollSpy).toHaveBeenCalledTimes(1);
    });

    it("detaches an aborted caller immediately with running while a concurrent shared-flight caller resolves done and cleans up signal listeners", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ job_id: "17901962000000055" })
      } as any);

      // Hold the poll response open until the test releases it, so abort detachment is verified by
      // event order with zero wall-clock race.
      let answerPoll: () => void = () => {};
      const pollStarted = new Promise<void>((started) => {
        vi.spyOn(https, "request").mockImplementation((_url: any, _options: any, callback: any) => {
          const mockReq = new EventEmitter() as any;
          mockReq.write = vi.fn();
          mockReq.end = vi.fn();
          mockReq.destroy = vi.fn();

          const mockRes = new EventEmitter() as any;
          mockRes.statusCode = 200;
          mockRes.setEncoding = vi.fn();

          started();
          answerPoll = () => {
            callback(mockRes);
            mockRes.emit("data", JSON.stringify({
              status: "DONE",
              prediction: "-1.85",
              distance_to_interface: "3.00"
            }));
            mockRes.emit("end");
          };

          return mockReq;
        });
      });

      const controller1 = new AbortController();
      const controller2 = new AbortController();
      const removeListenerSpy = vi.spyOn(controller2.signal, "removeEventListener");

      const p1 = evaluateDdmutPpi(SAMPLE_MULTI_CHAIN_PDB, "A", "A1V", 5000, controller1.signal, 10);
      const p2 = evaluateDdmutPpi(SAMPLE_MULTI_CHAIN_PDB, "A", "A1V", 5000, controller2.signal, 10);

      await pollStarted;
      controller1.abort();
      // The poll is still unanswered here: a caller that waited for the shared job would never settle.
      expect(await p1).toEqual({ status: "running" });

      answerPoll();
      const r2 = await p2;
      expect(r2.status).toBe("done");
      expect(r2.status === "done" && r2.result.ddgBind).toBe(-1.85);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(removeListenerSpy).toHaveBeenCalledWith("abort", expect.any(Function));
    });
  });

  describe("httpGetWithBody", () => {
    it("rejects when response stream emits an error mid-stream", async () => {
      const mockReq = new EventEmitter() as any;
      mockReq.write = vi.fn();
      mockReq.end = vi.fn();
      mockReq.destroy = vi.fn();

      vi.spyOn(https, "request").mockImplementation((url: any, options: any, callback: any) => {
        const mockRes = new EventEmitter() as any;
        mockRes.statusCode = 200;
        mockRes.setEncoding = vi.fn();

        process.nextTick(() => {
          callback(mockRes);
          mockRes.emit("data", "partial-data");
          mockRes.emit("error", new Error("ECONNRESET"));
        });

        return mockReq;
      });

      await expect(httpGetWithBody("https://biosig.lab.uq.edu.au/test", "a=1", {}, 5000))
        .rejects.toThrow("ECONNRESET");
      expect(mockReq.destroy).toHaveBeenCalled();
    });

    it("rejects and destroys request when payload exceeds 5MB size limit", async () => {
      const mockReq = new EventEmitter() as any;
      mockReq.write = vi.fn();
      mockReq.end = vi.fn();
      mockReq.destroy = vi.fn();

      vi.spyOn(https, "request").mockImplementation((url: any, options: any, callback: any) => {
        const mockRes = new EventEmitter() as any;
        mockRes.statusCode = 200;
        mockRes.setEncoding = vi.fn();

        process.nextTick(() => {
          callback(mockRes);
          mockRes.emit("data", "x".repeat(6 * 1024 * 1024));
        });

        return mockReq;
      });

      await expect(httpGetWithBody("https://biosig.lab.uq.edu.au/test", "a=1", {}, 5000))
        .rejects.toThrow("BioSig response exceeded maximum allowed payload size (5MB)");
      expect(mockReq.destroy).toHaveBeenCalled();
    });

    it("rejects when request exceeds overall timeout deadline", async () => {
      const mockReq = new EventEmitter() as any;
      mockReq.write = vi.fn();
      mockReq.end = vi.fn();
      mockReq.destroy = vi.fn();

      vi.spyOn(https, "request").mockImplementation((url: any, options: any, callback: any) => {
        return mockReq;
      });

      await expect(httpGetWithBody("https://biosig.lab.uq.edu.au/test", "a=1", {}, 50))
        .rejects.toThrow("BioSig request timed out after 50ms");
      expect(mockReq.destroy).toHaveBeenCalled();
    });
  });
});
