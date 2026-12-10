import path from "node:path";

/** The per-file rules behind `check-formatting.ts`: what each file must look like, and how `--fix` repairs it. */

export type FormattingRule =
  | "NO_UTF8_BOM"
  | "LF_LINE_ENDINGS"
  | "NO_TAB_INDENTATION"
  | "NO_TRAILING_WHITESPACE"
  | "FINAL_NEWLINE"
  | "NO_MERGE_CONFLICT_MARKERS"
  | "VALID_JSON";

export interface FormattingViolation {
  file: string;
  line: number;
  rule: FormattingRule;
  fixable: boolean;
  message: string;
}

const SPACE_INDENT_EXTENSIONS = /\.(ts|tsx|js|jsx|mjs|cjs|css|scss|json|yml|yaml)$/;
const JSONC_FILES = new Set([".oxlintrc.json", "tsconfig.json"]);

/** Strip `//` and `/* ... *\/` comments outside JSON string literals for JSONC files. */
function stripJsonComments(input: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < input.length) {
    const ch = input[i];
    const next = input[i + 1];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < input.length && input[i] !== "\n") i += 1;
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) {
        if (input[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/** The JSON parse error in a file, or null. */
function jsonProblem(relPath: string, text: string): string | null {
  const baseName = path.posix.basename(relPath);
  const commentsAllowed = JSONC_FILES.has(baseName) || baseName.startsWith("tsconfig.");
  try {
    JSON.parse(commentsAllowed ? stripJsonComments(text) : text);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

export function normalizeBufferContent(relPath: string, raw: Buffer): Buffer {
  let bytes = raw;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    bytes = bytes.subarray(3);
  }
  if (bytes.length === 0) return bytes;

  let text = bytes.toString("utf-8").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const isMarkdown = relPath.endsWith(".md");
  const checkTabs = SPACE_INDENT_EXTENSIONS.test(relPath);

  const lines = text.split("\n");
  // Drop trailing empty split element(s) so we can re-append exactly one final newline.
  while (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  const cleaned = lines.map((line) => {
    let next = line;
    if (checkTabs) {
      next = next.replace(/^\t+/, (tabs) => "  ".repeat(tabs.length));
    }
    if (!isMarkdown) {
      next = next.replace(/[ \t]+$/, "");
    }
    return next;
  });

  if (cleaned.length === 0) return Buffer.alloc(0);
  return Buffer.from(`${cleaned.join("\n")}\n`, "utf-8");
}

export function inspectSingleFile(relPath: string, raw: Buffer): FormattingViolation[] {
  const violations: FormattingViolation[] = [];
  let offset = 0;

  if (raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) {
    violations.push({
      file: relPath,
      line: 1,
      rule: "NO_UTF8_BOM",
      fixable: true,
      message: "File begins with a UTF-8 byte-order mark (0xEFBBBF). Save as UTF-8 without BOM (or run `npm run format`).",
    });
    offset = 3;
  }

  const body = raw.subarray(offset);
  if (body.length === 0) return violations;

  const text = body.toString("utf-8");

  const crIndex = text.indexOf("\r");
  if (crIndex !== -1) {
    const line = text.slice(0, crIndex).split("\n").length;
    violations.push({
      file: relPath,
      line,
      rule: "LF_LINE_ENDINGS",
      fixable: true,
      message: "File contains CRLF/CR line endings. `.editorconfig` and `.gitattributes` require LF (`\\n`).",
    });
  }

  if (!text.endsWith("\n")) {
    const line = text.split(/\r?\n/).length;
    violations.push({
      file: relPath,
      line,
      rule: "FINAL_NEWLINE",
      fixable: true,
      message: "File does not end with a trailing newline.",
    });
  }

  const normalizedLines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  if (normalizedLines[normalizedLines.length - 1] === "") {
    normalizedLines.pop();
  }

  const checkTabs = SPACE_INDENT_EXTENSIONS.test(relPath);
  const trimTrailing = !relPath.endsWith(".md");
  let reportedTab = false;
  let reportedTrailing = false;

  for (let i = 0; i < normalizedLines.length; i += 1) {
    const ln = normalizedLines[i];
    const lineNo = i + 1;

    if (/^(<{7}|>{7}) /.test(ln)) {
      violations.push({
        file: relPath,
        line: lineNo,
        rule: "NO_MERGE_CONFLICT_MARKERS",
        fixable: false,
        message: `Unresolved Git merge conflict marker on line ${lineNo}.`,
      });
    }

    if (checkTabs && !reportedTab && /^\t+/.test(ln)) {
      reportedTab = true;
      violations.push({
        file: relPath,
        line: lineNo,
        rule: "NO_TAB_INDENTATION",
        fixable: true,
        message: "Leading tab indentation found; `.editorconfig` requires 2-space indentation.",
      });
    }

    if (trimTrailing && !reportedTrailing && /[ \t]+$/.test(ln)) {
      reportedTrailing = true;
      violations.push({
        file: relPath,
        line: lineNo,
        rule: "NO_TRAILING_WHITESPACE",
        fixable: true,
        message: "Trailing horizontal whitespace found; trim trailing spaces/tabs (or run `npm run format`).",
      });
    }
  }

  const jsonError = relPath.endsWith(".json") ? jsonProblem(relPath, text) : null;
  if (jsonError) {
    violations.push({ file: relPath, line: 1, rule: "VALID_JSON", fixable: false, message: `Invalid JSON: ${jsonError}` });
  }

  return violations;
}
