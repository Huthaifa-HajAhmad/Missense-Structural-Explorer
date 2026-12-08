---
trigger: always_on
description: What a review may read and what a bug hunt may change, and when to stop and ask.
---

# Reviewing vs bug hunting

- **Reviewing** audits a surface and produces findings. It does not edit, does not widen its scope, and
  never goes green by weakening a test.
- **Bug hunting** fixes a defect. It edits only the reviewed surface (tab, panel, `shared/<tab>Evidence.ts`,
  rail, `<tab>.css`, their tests) plus every copy of a shared invariant the fix must reach (thresholds,
  engine parity, attributions). A copy it cannot reach becomes a named follow-up.

Stop rules:

1. A review that edits is a bug hunt. Say so and name the surface.
2. **Changing what the rule engine classifies** (a criterion, a strength, which tools vote) is the owner's
   decision. Ask once, with the finding and the recommended option first. Everything reversible (wrong
   labels, citations, swapped bars, drifted copies) is a fix, not a question.
3. A defect outside the surface is recorded as a follow-up, not chased.
4. Never delete or skip a test to go green. Update a test whose expectation encoded the old wrong value,
   and cite the new source.
5. Never edit another agent's concurrent work; do not switch a shared branch or stage their files.
6. Unrequested redesigns, dependency upgrades, broad refactors and dead-code sweeps are separate tasks.
