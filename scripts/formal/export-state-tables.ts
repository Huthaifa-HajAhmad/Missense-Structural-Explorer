import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { FINAL_JOB_STATUSES, INITIAL_JOB_STATUSES, JOB_STATUSES, JOB_STATUS_MOVES } from "../../src/shared/jobStatus.ts";

/**
 * Writes the job-status table from `src/shared/jobStatus.ts` into Lean (`formal/lean/JobStatus/Generated.lean`),
 * so the Lean proofs are about the table the code uses and never about a copy typed by hand.
 *
 *   npm run formal:export           rewrite the Lean file
 *   npm run formal:export -- --check  fail when the Lean file is out of date (the test suite runs this too:
 *                                      scripts/__tests__/formal-models.test.ts)
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const GENERATED_LEAN = path.join(ROOT, "formal/lean/JobStatus/Generated.lean");

const ctor = (s: string) => `.${s}`;
const list = (xs: readonly string[]) => `[${xs.map(ctor).join(", ")}]`;

export function renderJobStatusLean(): string {
  return [
    "-- Written by `npm run formal:export` from src/shared/jobStatus.ts. Do not edit by hand.",
    "namespace JobStatus",
    "",
    "inductive Status where",
    ...JOB_STATUSES.map((s) => `  | ${s}`),
    "  deriving DecidableEq, Repr",
    "",
    `def all : List Status := ${list(JOB_STATUSES)}`,
    `def final : List Status := ${list(FINAL_JOB_STATUSES)}`,
    `def initial : List Status := ${list(INITIAL_JOB_STATUSES)}`,
    "def moves : List (Status × Status) :=",
    `  [${JOB_STATUS_MOVES.map((m) => `(${ctor(m.from)}, ${ctor(m.to)})`).join(", ")}]`,
    "",
    "end JobStatus",
    "",
  ].join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const want = renderJobStatusLean();
  if (process.argv.includes("--check")) {
    const have = fs.existsSync(GENERATED_LEAN) ? fs.readFileSync(GENERATED_LEAN, "utf8") : "";
    if (have !== want) {
      console.error(`${path.relative(ROOT, GENERATED_LEAN)} is out of date. Run: npm run formal:export`);
      process.exit(1);
    }
    console.log("Lean tables are up to date.");
  } else {
    fs.writeFileSync(GENERATED_LEAN, want);
    console.log(`Wrote ${path.relative(ROOT, GENERATED_LEAN)}`);
  }
}
