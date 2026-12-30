import { spawn, type ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runInJobMeter, meterChildProcess } from "./job-meter.ts";
import {
  ProcessTreeSampler,
  _resetProcessTableCache,
  listProcessesShared,
  parseProcStatus,
  parsePsOutput,
  parseWindowsProcessList,
  sampleLinuxSubtree,
  treeRssBytes,
  type LinuxSubtreeDeps,
  type ProcessEntry,
} from "./process-sampler.ts";

/**
 * WP-0 acceptance: "a spawned child that allocates a known amount". The real-process tests run on this
 * machine's own lister (Linux `/proc`, macOS `ps`, Windows PowerShell); the rest is pure.
 */

const MiB = 1024 * 1024;
const children: ChildProcess[] = [];

/** A Node child that fills `mib` MiB, says "ready", and stays alive until killed. */
function allocatingChild(mib: number): Promise<ChildProcess> {
  const code = `const b = Buffer.alloc(${mib} * 1024 * 1024, 1); process.stdout.write("ready"); setInterval(() => b[0]++, 1000);`;
  const child = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  return new Promise((resolve, reject) => {
    child.stdout!.once("data", () => resolve(child));
    child.once("error", reject);
  });
}

beforeEach(() => _resetProcessTableCache());
afterEach(() => {
  for (const c of children.splice(0)) c.kill("SIGKILL");
});

describe("process tree memory", () => {
  it("parses Linux /proc status, preferring the kernel's high-water mark", () => {
    const status = "Name:\tjava\nPPid:\t41\nVmHWM:\t  204800 kB\nVmRSS:\t  102400 kB\n";
    expect(parseProcStatus(42, status)).toEqual({ pid: 42, ppid: 41, rssBytes: 200 * MiB });
    expect(parseProcStatus(43, "Name:\tbash\nPPid:\t1\nVmRSS:\t 1024 kB\n")).toEqual({ pid: 43, ppid: 1, rssBytes: 1 * MiB });
    expect(parseProcStatus(2, "Name:\tkthreadd\nPPid:\t0\n")).toEqual({ pid: 2, ppid: 0, rssBytes: 0 });
    expect(parseProcStatus(9, "garbage")).toBeNull();
  });

  it("parses ps and the Windows process list", () => {
    expect(parsePsOutput("  10     1   2048\n  11    10   1024\nbad line\n")).toEqual([
      { pid: 10, ppid: 1, rssBytes: 2 * MiB },
      { pid: 11, ppid: 10, rssBytes: 1 * MiB },
    ]);
    expect(parseWindowsProcessList("4,0,1048576\r\n500,4,2097152\r\n\r\n")).toEqual([
      { pid: 4, ppid: 0, rssBytes: 1 * MiB },
      { pid: 500, ppid: 4, rssBytes: 2 * MiB },
    ]);
  });

  it("sums a root and all its descendants, once each, and survives a parent-pid cycle", () => {
    const list: ProcessEntry[] = [
      { pid: 1, ppid: 0, rssBytes: 999 * MiB }, // not part of the tree
      { pid: 10, ppid: 1, rssBytes: 1 * MiB }, // the shell script
      { pid: 11, ppid: 10, rssBytes: 300 * MiB }, // the JVM it starts
      { pid: 12, ppid: 11, rssBytes: 5 * MiB }, // a grandchild
      { pid: 20, ppid: 21, rssBytes: 7 * MiB }, // a reused-pid cycle
      { pid: 21, ppid: 20, rssBytes: 7 * MiB },
    ];
    expect(treeRssBytes(list, [10])).toBe(306 * MiB);
    expect(treeRssBytes(list, [10, 11])).toBe(306 * MiB); // overlapping roots count once
    expect(treeRssBytes(list, [20])).toBe(14 * MiB);
    expect(treeRssBytes(list, [404])).toBe(0); // already exited
  });

  it("adds trees that run at the same time, and keeps the highest total", async () => {
    let phase = 0;
    const frames: ProcessEntry[][] = [
      [{ pid: 10, ppid: 1, rssBytes: 100 }, { pid: 20, ppid: 1, rssBytes: 50 }],
      [{ pid: 10, ppid: 1, rssBytes: 40 }],
    ];
    const sampler = new ProcessTreeSampler({ intervalMs: 60_000, list: async () => frames[Math.min(phase, 1)] });
    sampler.track(10);
    sampler.track(20);
    await sampler.sample();
    expect(sampler.peakBytes).toBe(150);
    phase = 1;
    await sampler.sample();
    expect(await sampler.stop()).toBe(150);
  });

  it("shares one process listing between concurrent samplers (no N-way enumeration)", async () => {
    const [a, b] = await Promise.all([listProcessesShared(), listProcessesShared()]);
    // The same array instance: the second caller joined the first's listing instead of starting another.
    expect(a).toBe(b);
  });

  it("never throws when listing fails; the peak simply stays unknown", async () => {
    const sampler = new ProcessTreeSampler({ intervalMs: 60_000, list: async () => { throw new Error("EPERM"); } });
    sampler.track(10);
    await sampler.sample();
    expect(await sampler.stop()).toBeNull();
  });

  it("reports unknown rather than a fabricated zero, and a root that is not listed adds nothing", async () => {
    const zero = new ProcessTreeSampler({ intervalMs: 60_000, list: async () => [{ pid: 10, ppid: 1, rssBytes: 0 }] });
    zero.track(10);
    await zero.sample();
    expect(await zero.stop()).toBeNull(); // total 0 => still unknown, never a fake 0-byte peak

    const missing = new ProcessTreeSampler({ intervalMs: 60_000, list: async () => [{ pid: 1, ppid: 0, rssBytes: 999 }] });
    missing.track(404);
    await missing.sample();
    expect(await missing.stop()).toBeNull();
  });

  it("counts a self-parented process once, and ignores track() after stop()", async () => {
    const sampler = new ProcessTreeSampler({ intervalMs: 60_000, list: async () => [{ pid: 5, ppid: 5, rssBytes: 3 * MiB }] });
    sampler.track(5); // Windows pid reuse / pid 0 shape: ppid === pid
    await sampler.sample();
    expect(sampler.peakBytes).toBe(3 * MiB);
    await sampler.stop();
    sampler.track(6); // stopped: a no-op, exactly as job-meter relies on
    await sampler.sample();
    expect(sampler.peakBytes).toBe(3 * MiB);
  });

  it("measures a real child that allocates a known amount", async () => {
    const sampler = new ProcessTreeSampler({ intervalMs: 200 });
    const child = await allocatingChild(256);
    sampler.track(child.pid);
    await sampler.sample();
    const peak = await sampler.stop();
    expect(peak).not.toBeNull();
    // The buffer plus Node's own footprint: at least the 256 MiB written, and not wildly more.
    expect(peak!).toBeGreaterThanOrEqual(240 * MiB);
    expect(peak!).toBeLessThan(1024 * MiB);
  }, 30_000);
});

describe("job meter", () => {
  it("counts a child started inside a metered job, and ignores one started outside", async () => {
    const outside = await allocatingChild(64);
    meterChildProcess(outside); // no job: a no-op, nothing to assert but that it does not throw

    const sampler = new ProcessTreeSampler({ intervalMs: 200 });
    await runInJobMeter(sampler, async () => {
      // Across an await, as in the runners: the job still owns what it starts.
      await new Promise((r) => setTimeout(r, 10));
      const child = await allocatingChild(192);
      meterChildProcess(child);
      await sampler.sample();
    });
    const peak = await sampler.stop();
    expect(peak!).toBeGreaterThanOrEqual(180 * MiB);
  }, 30_000);

  it("does not credit one job's child to another job running at the same time", async () => {
    // Two metered jobs with clearly different child sizes, running concurrently. If the AsyncLocalStorage
    // contexts leaked into each other (the property the design must guarantee), the small job's peak
    // would approach the big one's.
    const big = new ProcessTreeSampler({ intervalMs: 150 });
    const small = new ProcessTreeSampler({ intervalMs: 150 });
    const bigChild = await allocatingChild(256);
    const smallChild = await allocatingChild(48);
    await Promise.all([
      runInJobMeter(big, async () => { meterChildProcess(bigChild); await big.sample(); }),
      runInJobMeter(small, async () => { meterChildProcess(smallChild); await small.sample(); }),
    ]);
    const bigPeak = await big.stop();
    const smallPeak = await small.stop();
    expect(bigPeak!).toBeGreaterThanOrEqual(240 * MiB);
    expect(smallPeak!).toBeGreaterThanOrEqual(40 * MiB); // its own 48 MiB child
    expect(smallPeak!).toBeLessThan(bigPeak! - 128 * MiB); // and NOT the big job's 256 MiB child
  }, 30_000);
});

function errnoError(code: string): NodeJS.ErrnoException {
  const err = new Error(code) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

interface MockProcNode {
  status?: string | NodeJS.ErrnoException;
  task?: string[] | NodeJS.ErrnoException;
  children?: Record<string, string | NodeJS.ErrnoException>;
  accessErrors?: Record<string, NodeJS.ErrnoException>;
}

function makeMockProc(nodes: Record<number, MockProcNode>, fallbackEntries: ProcessEntry[] = []) {
  const accessedPaths: string[] = [];
  let readFileCalls = 0;
  let readdirCalls = 0;
  let accessCalls = 0;
  let fallbackCalls = 0;

  const deps: LinuxSubtreeDeps = {
    readFile: async (path: string) => {
      readFileCalls++;
      accessedPaths.push(path);
      const statusMatch = path.match(/^\/proc\/(\d+)\/status$/);
      if (statusMatch) {
        const node = nodes[Number(statusMatch[1])];
        if (!node || node.status === undefined) throw errnoError("ENOENT");
        if (typeof node.status !== "string") throw node.status;
        return node.status;
      }
      const childrenMatch = path.match(/^\/proc\/(\d+)\/task\/(\d+)\/children$/);
      if (childrenMatch) {
        const node = nodes[Number(childrenMatch[1])];
        const val = node?.children?.[childrenMatch[2]];
        if (val === undefined) return "";
        if (typeof val !== "string") throw val;
        return val;
      }
      throw errnoError("ENOENT");
    },
    readdir: async (path: string) => {
      readdirCalls++;
      accessedPaths.push(path);
      const taskMatch = path.match(/^\/proc\/(\d+)\/task$/);
      if (taskMatch) {
        const node = nodes[Number(taskMatch[1])];
        if (!node || node.task === undefined) throw errnoError("ENOENT");
        if (!Array.isArray(node.task)) throw node.task;
        return node.task;
      }
      throw errnoError("ENOENT");
    },
    access: async (path: string) => {
      accessCalls++;
      accessedPaths.push(path);
      const tidMatch = path.match(/^\/proc\/(\d+)\/task\/(\d+)$/);
      if (tidMatch) {
        const node = nodes[Number(tidMatch[1])];
        const err = node?.accessErrors?.[tidMatch[2]];
        if (err) throw err;
        if (node && Array.isArray(node.task) && node.task.includes(tidMatch[2])) return;
      }
      throw errnoError("ENOENT");
    },
    fallbackList: async () => {
      fallbackCalls++;
      return fallbackEntries;
    },
  };

  return {
    deps,
    accessedPaths,
    counts: () => ({ readFileCalls, readdirCalls, accessCalls, fallbackCalls }),
  };
}

describe("sampleLinuxSubtree", () => {
  it("discovers children forked by non-leader threads via every <tid>/children", async () => {
    const mock = makeMockProc({
      10: {
        status: "Name:\tbox64\nPPid:\t1\nVmHWM:\t 1024 kB\n",
        task: ["10", "101"],
        children: { "10": "", "101": "11 " },
      },
      11: {
        status: "Name:\tfoldx\nPPid:\t10\nVmHWM:\t 2048 kB\n",
        task: ["11"],
        children: { "11": "" },
      },
    });

    expect(await sampleLinuxSubtree([10], mock.deps)).toBe(3 * MiB);
    expect(mock.counts().fallbackCalls).toBe(0);
    expect(mock.accessedPaths).toContain("/proc/10/task/101/children");
  });

  it("ignores empty tokens from space-terminated children and non-positive roots without reading pid 0", async () => {
    const mock = makeMockProc({
      10: {
        status: "Name:\troot\nPPid:\t1\nVmHWM:\t 1024 kB\n",
        task: ["10"],
        children: { "10": "101 102 " },
      },
      101: {
        status: "Name:\tworker1\nPPid:\t10\nVmHWM:\t 2048 kB\n",
        task: ["101"],
        children: { "101": "" },
      },
      102: {
        status: "Name:\tworker2\nPPid:\t10\nVmHWM:\t 3072 kB\n",
        task: ["102"],
        children: { "102": "" },
      },
    });

    expect(await sampleLinuxSubtree([0, -1, 10], mock.deps)).toBe(6 * MiB);
    expect(mock.accessedPaths.some((p) => p.startsWith("/proc/0/"))).toBe(false);
    expect(mock.accessedPaths.some((p) => p.startsWith("/proc/-1/"))).toBe(false);
    expect(mock.counts().fallbackCalls).toBe(0);

    const emptyRootMock = makeMockProc({});
    expect(await sampleLinuxSubtree([0, -1], emptyRootMock.deps)).toBe(0);
    expect(emptyRootMock.counts()).toEqual({ readFileCalls: 0, readdirCalls: 0, accessCalls: 0, fallbackCalls: 0 });
  });

  it("counts cycles and overlapping roots once without looping", async () => {
    const mock = makeMockProc({
      10: {
        status: "Name:\ta\nPPid:\t11\nVmHWM:\t 4096 kB\n",
        task: ["10"],
        children: { "10": "11 " },
      },
      11: {
        status: "Name:\tb\nPPid:\t10\nVmHWM:\t 5120 kB\n",
        task: ["11"],
        children: { "11": "10 " },
      },
    });

    expect(await sampleLinuxSubtree([10, 11], mock.deps)).toBe(9 * MiB);
    expect(mock.accessedPaths.filter((p) => p === "/proc/10/status")).toHaveLength(1);
    expect(mock.accessedPaths.filter((p) => p === "/proc/11/status")).toHaveLength(1);
    expect(mock.counts().fallbackCalls).toBe(0);
  });

  it("prefers VmHWM over VmRSS and treats missing memory fields as 0 bytes", async () => {
    const mock = makeMockProc({
      10: {
        status: "Name:\tjava\nPPid:\t1\nVmHWM:\t 4096 kB\nVmRSS:\t 1024 kB\n",
        task: ["10"],
        children: { "10": "11 12 " },
      },
      11: {
        status: "Name:\tbash\nPPid:\t10\nVmRSS:\t 2048 kB\n",
        task: ["11"],
        children: { "11": "" },
      },
      12: {
        status: "Name:\tkworker\nPPid:\t10\n",
        task: ["12"],
        children: { "12": "" },
      },
    });

    expect(await sampleLinuxSubtree([10], mock.deps)).toBe(6 * MiB);
    expect(mock.counts().fallbackCalls).toBe(0);
  });

  it("skips dead PIDs on ENOENT or ESRCH reading status or task without falling back", async () => {
    const mock = makeMockProc({
      10: {
        status: "Name:\tparent\nPPid:\t1\nVmHWM:\t 1024 kB\n",
        task: ["10"],
        children: { "10": "11 12 13 " },
      },
      11: {
        status: errnoError("ENOENT"),
        task: ["11"],
      },
      12: {
        status: "Name:\texiting\nPPid:\t10\nVmHWM:\t 2048 kB\n",
        task: errnoError("ESRCH"),
      },
      13: {
        status: "Name:\talive\nPPid:\t10\nVmHWM:\t 3072 kB\n",
        task: ["13"],
        children: { "13": "" },
      },
    });

    expect(await sampleLinuxSubtree([10], mock.deps)).toBe(4 * MiB);
    expect(mock.counts().fallbackCalls).toBe(0);
  });

  it("skips exited threads when children and task/<tid> both report ENOENT or ESRCH without latching fallback", async () => {
    const mock = makeMockProc({
      10: {
        status: "Name:\tparent\nPPid:\t1\nVmHWM:\t 1024 kB\n",
        task: ["10", "101", "102"],
        children: {
          "10": "11 ",
          "101": errnoError("ENOENT"),
          "102": errnoError("ENOENT"),
        },
        accessErrors: {
          "101": errnoError("ENOENT"),
          "102": errnoError("ESRCH"),
        },
      },
      11: {
        status: "Name:\tchild\nPPid:\t10\nVmHWM:\t 2048 kB\n",
        task: ["11"],
        children: { "11": "" },
      },
    });

    expect(await sampleLinuxSubtree([10], mock.deps)).toBe(3 * MiB);
    const afterFirst = mock.counts();
    expect(afterFirst.fallbackCalls).toBe(0);
    expect(afterFirst.accessCalls).toBe(2);

    // Second call still walks /proc because dead threads must not latch procChildrenUnsupported.
    expect(await sampleLinuxSubtree([10], mock.deps)).toBe(3 * MiB);
    const afterSecond = mock.counts();
    expect(afterSecond.fallbackCalls).toBe(0);
    expect(afterSecond.readFileCalls).toBe(afterFirst.readFileCalls * 2);
  });

  it("latches fallback on missing CONFIG_PROC_CHILDREN (children ENOENT, task/<tid> exists) and resets cleanly", async () => {
    const unsupportedMock = makeMockProc(
      {
        10: {
          status: "Name:\tparent\nPPid:\t1\nVmHWM:\t 1024 kB\n",
          task: ["10"],
          children: { "10": errnoError("ENOENT") },
        },
      },
      [
        { pid: 10, ppid: 1, rssBytes: 1 * MiB },
        { pid: 11, ppid: 10, rssBytes: 9 * MiB },
      ],
    );

    expect(await sampleLinuxSubtree([10], unsupportedMock.deps)).toBe(10 * MiB);
    const afterFirst = unsupportedMock.counts();
    expect(afterFirst.fallbackCalls).toBe(1);
    expect(afterFirst.accessCalls).toBe(1);

    // Subsequent call short-circuits straight to fallback without touching /proc.
    expect(await sampleLinuxSubtree([10], unsupportedMock.deps)).toBe(10 * MiB);
    const afterSecond = unsupportedMock.counts();
    expect(afterSecond.fallbackCalls).toBe(2);
    expect(afterSecond.readFileCalls).toBe(afterFirst.readFileCalls);
    expect(afterSecond.readdirCalls).toBe(afterFirst.readdirCalls);
    expect(afterSecond.accessCalls).toBe(afterFirst.accessCalls);

    // Resetting clears the latch so /proc subtree sampling resumes.
    _resetProcessTableCache();
    const healthyMock = makeMockProc({
      10: {
        status: "Name:\tparent\nPPid:\t1\nVmHWM:\t 1024 kB\n",
        task: ["10"],
        children: { "10": "11 " },
      },
      11: {
        status: "Name:\tchild\nPPid:\t10\nVmHWM:\t 2048 kB\n",
        task: ["11"],
        children: { "11": "" },
      },
    });
    expect(await sampleLinuxSubtree([10], healthyMock.deps)).toBe(3 * MiB);
    expect(healthyMock.counts().fallbackCalls).toBe(0);
    expect(healthyMock.counts().readFileCalls).toBeGreaterThan(0);
  });

  it("latches fallback on EACCES or EPERM reading children", async () => {
    for (const code of ["EACCES", "EPERM"] as const) {
      _resetProcessTableCache();
      const mock = makeMockProc(
        {
          10: {
            status: "Name:\tparent\nPPid:\t1\nVmHWM:\t 1024 kB\n",
            task: ["10"],
            children: { "10": errnoError(code) },
          },
        },
        [{ pid: 10, ppid: 1, rssBytes: 7 * MiB }],
      );

      expect(await sampleLinuxSubtree([10], mock.deps)).toBe(7 * MiB);
      const afterFirst = mock.counts();
      expect(afterFirst.fallbackCalls).toBe(1);

      expect(await sampleLinuxSubtree([10], mock.deps)).toBe(7 * MiB);
      const afterSecond = mock.counts();
      expect(afterSecond.fallbackCalls).toBe(2);
      expect(afterSecond.readFileCalls).toBe(afterFirst.readFileCalls);
      expect(afterSecond.readdirCalls).toBe(afterFirst.readdirCalls);
      expect(afterSecond.accessCalls).toBe(afterFirst.accessCalls);
    }
  });

  it("latches fallback on EACCES or EPERM reading status or task without returning partial RSS", async () => {
    for (const code of ["EACCES", "EPERM"] as const) {
      const scenarios: Array<{ nodes: Record<number, MockProcNode>; fallback: ProcessEntry[]; expected: number }> = [
        {
          nodes: { 10: { status: errnoError(code), task: ["10"] } },
          fallback: [{ pid: 10, ppid: 1, rssBytes: 7 * MiB }],
          expected: 7 * MiB,
        },
        {
          nodes: { 10: { status: "Name:\tparent\nPPid:\t1\nVmHWM:\t 1024 kB\n", task: errnoError(code) } },
          fallback: [{ pid: 10, ppid: 1, rssBytes: 7 * MiB }],
          expected: 7 * MiB,
        },
        {
          nodes: {
            10: { status: "Name:\tparent\nPPid:\t1\nVmHWM:\t 1024 kB\n", task: ["10"], children: { "10": "11 " } },
            11: { status: errnoError(code), task: ["11"] },
          },
          fallback: [
            { pid: 10, ppid: 1, rssBytes: 1 * MiB },
            { pid: 11, ppid: 10, rssBytes: 9 * MiB },
          ],
          expected: 10 * MiB,
        },
        {
          nodes: {
            10: { status: "Name:\tparent\nPPid:\t1\nVmHWM:\t 1024 kB\n", task: ["10"], children: { "10": "11 " } },
            11: { status: "Name:\tchild\nPPid:\t10\nVmHWM:\t 9216 kB\n", task: errnoError(code) },
          },
          fallback: [
            { pid: 10, ppid: 1, rssBytes: 1 * MiB },
            { pid: 11, ppid: 10, rssBytes: 9 * MiB },
          ],
          expected: 10 * MiB,
        },
      ];

      for (const scenario of scenarios) {
        _resetProcessTableCache();
        const mock = makeMockProc(scenario.nodes, scenario.fallback);

        expect(await sampleLinuxSubtree([10], mock.deps)).toBe(scenario.expected);
        const afterFirst = mock.counts();
        expect(afterFirst.fallbackCalls).toBe(1);

        expect(await sampleLinuxSubtree([10], mock.deps)).toBe(scenario.expected);
        const afterSecond = mock.counts();
        expect(afterSecond.fallbackCalls).toBe(2);
        expect(afterSecond.readFileCalls).toBe(afterFirst.readFileCalls);
        expect(afterSecond.readdirCalls).toBe(afterFirst.readdirCalls);
        expect(afterSecond.accessCalls).toBe(afterFirst.accessCalls);
      }
    }
  });

  it("excludes PID-reused descendants whose PPid mismatches expected parent and does not queue their children", async () => {
    const mock = makeMockProc({
      10: {
        status: "Name:\troot\nPPid:\t1\nVmHWM:\t 1024 kB\n",
        task: ["10"],
        children: { "10": "11 13 " },
      },
      11: {
        status: "Name:\tunrelated\nPPid:\t999\nVmHWM:\t 102400 kB\n",
        task: ["11"],
        children: { "11": "12 " },
      },
      12: {
        status: "Name:\tunrelated-child\nPPid:\t11\nVmHWM:\t 204800 kB\n",
        task: ["12"],
        children: { "12": "" },
      },
      13: {
        status: "Name:\treal-child\nPPid:\t10\nVmHWM:\t 2048 kB\n",
        task: ["13"],
        children: { "13": "14 " },
      },
      14: {
        status: "Name:\treal-grandchild\nPPid:\t13\nVmHWM:\t 3072 kB\n",
        task: ["14"],
        children: { "14": "" },
      },
    });

    expect(await sampleLinuxSubtree([10], mock.deps)).toBe(6 * MiB);
    expect(mock.accessedPaths).not.toContain("/proc/11/task/11/children");
    expect(mock.accessedPaths).not.toContain("/proc/12/status");
    expect(mock.counts().fallbackCalls).toBe(0);
  });

  it("uses opts.list override even when process.platform is linux", async () => {
    const original = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    let listCalls = 0;
    try {
      const sampler = new ProcessTreeSampler({
        intervalMs: 60_000,
        list: async () => {
          listCalls++;
          return [{ pid: 10, ppid: 1, rssBytes: 5 * MiB }];
        },
      });
      sampler.track(10);
      await sampler.sample();
      expect(await sampler.stop()).toBe(5 * MiB);
      expect(listCalls).toBeGreaterThanOrEqual(1);
    } finally {
      if (original) Object.defineProperty(process, "platform", original);
    }
  });
});
