import path from "path";

/** Warn this many days before the FoldX build stops working. */
export const FOLDX_EXPIRY_WARN_DAYS = 45;

/**
 * The date in a FoldX binary's name (`foldx_20261231`, `foldx_1_20270131.exe`) as YYYY-MM-DD. The
 * academic builds are time-limited and named for the day they stop working, so this is the date by
 * which the next build must be installed.
 */
export function foldxBuildExpiry(binaryPath: string): string | null {
  const m = path.basename(binaryPath).match(/(20\d{2})(\d{2})(\d{2})/);
  if (!m) return null;
  const month = Number(m[2]);
  const day = Number(m[3]);
  // Reject an impossible month/day (a stray 8-digit run in a file name) rather than print a fake date.
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/**
 * True once the day named by a FoldX build has fully PASSED — the build still works ON that day, so at
 * noon on the expiry date it is not yet expired (the old prior said it was).
 */
export function foldxBuildExpired(expiry: string, now: number): boolean {
  const end = Date.parse(`${expiry}T23:59:59.999Z`);
  return Number.isFinite(end) && now > end;
}

/** The expiry sentence for a FoldX build: silent when far off, a warning when near, an error when past. */
export function foldxExpiryNote(expiry: string, now: number): string {
  const msLeft = Date.parse(`${expiry}T23:59:59.999Z`) - now;
  if (!Number.isFinite(msLeft)) return ""; // foldxBuildExpiry rejects malformed dates, but never print "NaN"
  if (msLeft < 0) return `. This FoldX build stopped working on ${expiry}; install the current build from foldxsuite.crg.eu`;
  const daysLeft = Math.floor(msLeft / 86_400_000);
  if (daysLeft === 0) return `. This FoldX build stops working today (${expiry}); install the next build from foldxsuite.crg.eu before then`;
  if (daysLeft <= FOLDX_EXPIRY_WARN_DAYS) {
    return `. This FoldX build stops working on ${expiry} (in ${daysLeft} day${daysLeft === 1 ? "" : "s"}); install the next build from foldxsuite.crg.eu before then`;
  }
  return ` (build valid until ${expiry})`;
}
