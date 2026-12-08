---
trigger: always_on
description: Settled decisions for the stability engines (FoldX, StabilityOracle, ThermoMPNN, RaSP, ProtVar FoldX). Read before changing an engine, a budget or a repair rule.
---

# Stability engines: settled decisions

The code holds the paths, constants and measurements; its comments and tests say why. These are the
decisions no test can hold. Each was measured; reopen one only with a new held-out test.

* **No made-up numbers.** When an engine cannot compute a value, return `null` with the reason. Never
  estimate a ΔΔG, a pocket or a score from something else.
* **ProtVar FoldX is not a second vote.** It is FoldX again. Any new count over engines skips
  `referenceOnly` rows (`COUNTED_ENERGY_ENGINES`); `FOLDX_STAND_IN_RULE` decides when it stands in.
* **FoldX repair mode follows template size only** (`src/shared/foldxRepairMode.ts`), never the host,
  cache or load. Do not change the shell numbers, extend local repair, or add a recalibration, interval
  or band table without re-running the held-out comparison (`doc/FOLDX_LOCAL_SHELL_BENCH_2026-11-02.md`, §9).
* **FoldX gets one chain.** Partner chains made it worse (bench doc §9.7); do not send complexes.
* **All BuildModel runs enter the mean**; only |ΔΔG| > 20 kcal/mol is dropped. No MAD or Z-score filter.
* **Measure before changing a FoldX budget**: `npm run foldx:timing` on the host in question, in a container
  a blue/green deploy cannot replace. Native Windows numbers say nothing about Box64.
* **StabilityOracle inputs are our reconstruction.** Do not call its values the published model's or
  rescale them; read `doc/STABILITY_ORACLE_INPUTS_RESEARCH.md` before retrying minimisation or charges.
* **Retired engines stay retired** (ESM-2, SaProt, VESM, ESMC, ESM3, ESMFold, DynaMut2, DDMut):
  `doc/PROTEIN_LANGUAGE_MODELS_DECISION.md`, `doc/IN_SILICO_PRUNING_PLAN.md`.
* **A new model is checked against its authors' published outputs**, not only that it answers
  (`tools/test_published_reference.py`).
