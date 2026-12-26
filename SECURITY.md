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

## Known and accepted

Two reported vulnerabilities in `pptxgenjs` and its `image-size` dependency are knowingly **not** fixed.
The only available fix is a major downgrade to `pptxgenjs@4.0.0`, and it would buy nothing here:
`pptxgenjs` is loaded only in the browser, on demand, by `src/components/report/exportPptx.ts`, and that
code embeds no images at all — so the vulnerable JXL, HEIF and ICNS parsers are never reached. This will
be revisited when a patched `pptxgenjs` 4.x is published. Run `npm audit --omit=dev` to see the current
state.

## Supported versions

This is a single deployed application rather than a distributed library. Only the currently deployed
version is supported, and fixes go to the `main` branch.
