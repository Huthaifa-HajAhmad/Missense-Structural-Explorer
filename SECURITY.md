# Security policy

Missense & Fold (MissenseResolve®) helps interpret human missense variants. A wrong answer here can
reach a clinical decision, so we treat correctness bugs in the rule engine as security bugs: a
criterion applied on evidence that does not support it is a safety problem, not a cosmetic one.

## Reporting a vulnerability

Please report privately, not in a public issue.

- Use GitHub's **"Report a vulnerability"** button on the Security tab of this repository. That opens a
  private advisory only the maintainers can read.
- If that is unavailable, open a public issue containing **no details** — just a request for a private
  channel — and a maintainer will open an advisory.

Please include what you did, what happened, and what you expected. A proof of concept helps. If you
have a suggested fix, say so; if you would like to be credited in the advisory, tell us the name to use.

You should get a first reply within a week. We will tell you whether we can reproduce it, what we think
the severity is, and when we expect a fix. If we disagree about severity we will say why rather than
quietly downgrade it.

**Please do not** include real patient data, identifiable variants from a real case, or anything you
received under a clinical confidentiality obligation. A synthetic example is always enough to show a
bug. If a report would need such data to make sense, say so and we will arrange a different channel.

## What is in scope

- The deployed application and its API.
- The rule engine's ACMG/AMP criteria: evidence that does not support the criterion it is credited to,
  a criterion applied at the wrong strength, or a cached answer served after the rule that produced it
  changed.
- Authentication, the account model, the paired-computer ("agent") protocol, and anything that lets one
  user reach another user's data or jobs.
- Leaks of credentials, tokens, file paths, or internal addresses through any response.

## What is out of scope

- Denial of service by sending us a lot of traffic.
- Findings from automated scanners with no demonstrated impact on this application.
- Third-party scientific databases we read from (ClinVar, gnomAD, UniProt, PDBe and others). Report
  those to the database concerned; tell us too if our handling of their answer is unsafe.
- The absence of a hardening header that no current browser acts on.

## Keeping dependencies clean

`npm audit --omit=dev` should report zero vulnerabilities, and Dependabot opens a pull request whenever
an advisory affects something we use. If a fix is ever genuinely unavailable, record the reason here
rather than in a commit message, so a reader looking for it finds it.

Plain `npm audit`, without `--omit=dev`, reports more than zero, and that is expected: it also counts the
test and build toolchain, which never runs on the server or in anyone's browser. Today it reports two,
both inside the `e2e` test runner:

- `e2e` itself, and the copy of `zod` it installs for its own use at `node_modules/e2e/node_modules/zod`,
  version 4.6.1, where the advisory covers everything below 4.6.6. The advisory is memory exhaustion
  while validating an oversized collection. The application's own `zod` is 4.6.7 and is not affected.
- A fix exists: `e2e` 0.26.1, against the 0.21.3 we use. Before version 1.0 a minor step is a breaking
  step, so that is an upgrade with its own testing, not a security patch to take blind. We also did not
  pin the runner's internal `zod` forward with an `overrides` entry, because we cannot verify the runner
  still works against a version it did not choose.

Two advisories in `@vitest/mocker` — a path traversal, and code injection through registering a mock
without authentication — were cleared on 2026-12-26 by moving `vitest` and `@vitest/coverage-v8` to
4.1.12. Unlike the `e2e` pair, those two were reachable over the network by anyone who could talk to a
running development server, so they were worth taking at once.

One pin is deliberate. `pptxgenjs` depends on `image-size` 1.x, whose JXL, HEIF and ICNS parsers carry a
denial-of-service advisory, and no `pptxgenjs` release has moved off it. An `overrides` entry in
`package.json` pins `image-size` forward instead. That is safe because `pptxgenjs` never loads it: its
`browser` field maps `image-size` to `false`, no file in its `dist/` references it, and nothing on the
server imports `pptxgenjs` at all — the PowerPoint export runs only in the browser, on demand.

## Supported versions

This is a single deployed application rather than a distributed library. Only the currently deployed
version is supported, and fixes go to the `main` branch.
