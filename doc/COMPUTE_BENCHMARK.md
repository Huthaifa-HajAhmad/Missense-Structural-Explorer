# Compute benchmark

Wall time and peak memory of FoldX and P2Rank, measured by `npm run compute:benchmark`
(`scripts/compute-benchmark.ts`) the way production runs them. One section per machine class;
the JSON beside this file (`doc/compute-benchmark/`) holds the same numbers for tools.

- Memory is the peak of the whole process tree (Box64 + FoldX, or the P2Rank script + its JVM).
- **Prior** is what the placement engine assumes TODAY before it has eight jobs of its own telemetry
  (`foldxPriorP50Ms`, `src/shared/computeRouting.ts`), recomputed each time this file is rendered.
  Native RepairPDB is anchored on the SOD1 row below. P2Rank has no time prior.
- One run per row: a single measurement, not a distribution. The engine learns the spread from telemetry.
- Structures are AlphaFold models with one mutation in the middle of chain A. Production skips
  RepairPDB for AlphaFold models; here it is forced on an AlphaFold model (400 residues or fewer),
  so the RepairPDB row is a LOWER BOUND for the experimental structures production actually repairs
  (an AlphaFold model has almost nothing to repair).
- A BuildModel row marked `repaired input` ran on RepairPDB's output, so it is not comparable to a
  BuildModel row on the cleaned model.

## x64-native-20c-16g

Measured 2026-10-11 on win32/x64, 20 cores (13th Gen Intel(R) Core(TM) i7-13700H), 16 GiB.
Tools: foldx 5.1, p2rank 2.6-alpha; this FoldX build stops working on 2027-01-31.

| Tool | Step | Structure | Residues | Result | Wall time | Prior | Peak memory |
|---|---|---|---:|---|---:|---:|---:|
| FoldX | RepairPDB | SOD1 | 154 | completed | 49 s | 49 s | 57 MiB |
| FoldX | BuildModel x5 | SOD1 | 154 | completed (repaired input) | 4.2 s | 2.3 s | 70 MiB |
| P2Rank | predict | SOD1 | 154 | completed | 4.4 s |  | 444 MiB |
| FoldX | BuildModel x5 | GCK | 465 | completed | 2.6 s | 3.3 s | 155 MiB |
| P2Rank | predict | GCK | 465 | completed | 4.6 s |  | 520 MiB |
| FoldX | BuildModel x5 | SLC12A4 | 1085 | completed | 17 s | 5.4 s | 425 MiB |
| P2Rank | predict | SLC12A4 | 1085 | completed | 5.3 s |  | 480 MiB |

### Concurrency & P2Rank tuning (2026-12-17)

Measured locally on `x64-native-20c-16g` (win32/x64, 20 cores, 16 GiB, Adoptium JRE 17.0.21, FoldX 5.1, P2Rank 2.6-alpha) comparing baseline P2Rank (`P2RANK_JVM_OPTS=none`, default thread pool) against tuned P2Rank (`JAVA_TOOL_OPTIONS=-XX:TieredStopAtLevel=1`, `-threads 1`) across n=2 runs per structure plus quiet-host single/concurrent/serialized contention runs and a PyTorch CPU-thread microbenchmark. All numbers below were measured on `x64-native-20c-16g`; 2-vCPU ARM64 OCI settings are derived from these measurements and the Box64/FoldX queue invariants in `server/config.ts`.

#### P2Rank JVM & thread comparison (reproducibility verified)

| Structure | Residues | Pockets | Pocket equivalence | Baseline wall | Baseline peak RSS | Tuned (`-XX:TieredStopAtLevel=1 -threads 1`) wall | Tuned peak RSS |
|---|---:|---:|---|---:|---:|---:|---:|
| SOD1 | 154 | 1 | 100% identical (rank, score, prob, residues, volume) | 5.1 s | 476 MiB | 3.6 s | 456 MiB |
| GCK | 465 | 5 | 100% identical (rank, score, prob, residues, volume) | 7.7 s | 480 MiB | 5.0 s | 565 MiB |
| SLC12A4 | 1085 | 23 | 100% identical (rank, score, prob, residues, volume) | 7.3 s | 507 MiB | 4.9 s | 738 MiB |

#### Concurrent vs serialized contention matrix

| Workload | Total wall time | Interactive P2Rank latency | Peak memory | Notes |
|---|---:|---:|---:|---|
| P2Rank alone (GCK, untuned baseline) | 6.5 s | 6.5 s | 536 MiB | Default C2 JIT + multi-thread pool |
| P2Rank alone (GCK, tuned -XX:TieredStopAtLevel=1 -threads 1) | 3.7 s | 3.7 s | 450 MiB | -43% wall time, -16% peak RSS vs untuned in this single run; the n=2 comparison above shows higher peak RSS |
| FoldX BuildModel x5 alone (GCK, 465 res) | 3.6 s | n/a | 155 MiB | Native x64 BuildModel x5 (Dif_wt.fxout verified) |
| Overlapped: FoldX (GCK) + tuned P2Rank (GCK) | 4.2 s | 4.1 s | 796 MiB | 1 FoldX + 1 P2Rank concurrent (-41% total wall vs serialized; FoldX 4.2s, P2Rank 4.1s) |
| Serialized 1-slot: FoldX (GCK) -> tuned P2Rank (GCK) | 7.2 s | 7.2 s | 617 MiB | P2Rank waits behind FoldX (3.5s + 3.6s); on Box64 ARM64 this stalls interactive P2Rank behind multi-minute FoldX |
| 2x Concurrent tuned P2Rank (GCK + SLC12A4, uncapped) | 5.2 s | 4.2 s | 1,264 MiB | Two simultaneous JVMs double peak RAM (2.11x single-slot peak) |
| 2x Capped 1-slot tuned P2Rank (GCK -> SLC12A4, P2RANK_CONCURRENCY=1) | 8.3 s | 3.5 s | 599 MiB | -53% peak RAM vs 2x concurrent JVMs while keeping first pocket latency low |

#### Python sidecar CPU-thread microbenchmark

| `OMP_NUM_THREADS` / `TORCH_NUM_THREADS` | Wall time | Peak memory |
|---:|---:|---:|
| 1 | 244 ms | 204 MiB |
| 2 | 139 ms | 201 MiB |

#### Derived 2-vCPU ARM64 OCI settings

- Measured locally on `x64-native-20c-16g` (not directly benchmarked on ARM64 hardware here): `-XX:TieredStopAtLevel=1 -threads 1` cuts single-structure P2Rank wall time by 30-43% with 100% identical pocket rank, probability, score, lining residues, and descriptor volume across SOD1 (1 pocket), GCK (5 pockets), and SLC12A4 (23 pockets).
- Peak memory of one tuned P2Rank is not reliably lower. The isolated GCK run saved 16% (536 to 450 MiB), but the n=2 median peak RSS rose 18% on GCK (480 to 565 MiB) and 46% on SLC12A4 (507 to 738 MiB), and fell 4% on SOD1 (476 to 456 MiB). The memory saving to rely on is the one from running one JVM at a time (`P2RANK_CONCURRENCY=1`).
- Derived for 2-vCPU ARM64 OCI (`deploy/.env.example.oci`): keep `BIOPHYSICAL_CONCURRENCY=4` and `resolveFoldxConcurrency()=1` unchanged so interactive P2Rank never queues behind a multi-minute Box64 FoldX run (which serialized 1-slot queuing regressed).
- Derived for 2-vCPU ARM64 OCI: set `P2RANK_CONCURRENCY=1` (halving JVM RSS spikes from ~1,264 MiB to ~599 MiB), `P2RANK_THREADS=1`, and `P2RANK_JVM_OPTS="-XX:TieredStopAtLevel=1"` (scoped via child `JAVA_TOOL_OPTIONS` to P2Rank runs and `checkP2Rank` self-tests only).
- Derived for 2-vCPU ARM64 OCI: cap the Python sidecar (`tools/model_server.py`, `tools/model_server_app/models.py`) to `OMP_NUM_THREADS=1` / `torch.set_num_threads(1)` automatically on `<=2`-vCPU hosts (keeping `2` threads on `>=4`-vCPU hosts) so PyTorch OpenMP pools do not oversubscribe 2 vCPUs alongside 1 Box64 FoldX + 1 P2Rank JVM. `server/sidecar-supervisor.ts` starts the sidecar with the same default; an explicit `TORCH_NUM_THREADS` or `OMP_NUM_THREADS` wins.
