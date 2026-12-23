import path from "path";
import fs from "fs";
import os from "os";
import { filterPII, anonymizeGenomicCoordinate, hashClientIp } from "./security.ts";
import { resolveAuditLogPath } from "./runtime-paths.ts";

let auditWriteChain: Promise<void> = Promise.resolve();

/** Identifies this process even when two containers share the audit folder with the same PID. */
const PROCESS_TAG = `${os.hostname().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24) || "host"}-${process.pid}`;

function serializeAuditFileOp<T>(fn: () => Promise<T>): Promise<T> {
  const run = auditWriteChain.then(fn, fn);
  auditWriteChain = run.then(() => undefined, () => undefined);
  return run;
}

if (process.env.NODE_ENV === "test") {
  const globalStore = globalThis as unknown as { __mseTestCleanupFlushers?: Set<() => Promise<void>> };
  globalStore.__mseTestCleanupFlushers ??= new Set();
  globalStore.__mseTestCleanupFlushers.add(() => auditWriteChain);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function auditFileParts(configuredPath: string): { dir: string; base: string; ext: string } {
  const dir = path.dirname(configuredPath);
  const ext = path.extname(configuredPath);
  const base = path.basename(configuredPath, ext);
  return { dir, base, ext };
}

function dailyAuditPath(configuredPath: string, now = new Date()): string {
  const { dir, base, ext } = auditFileParts(configuredPath);
  const day = now.toISOString().slice(0, 10);
  return path.join(dir, `${base}-${day}-${PROCESS_TAG}${ext}`);
}

/** Returns the UTC end-of-day timestamp for a valid YYYY-MM-DD filename date, or null otherwise. */
function dailyFileEndMs(name: string, base: string, ext: string): number | null {
  const match = new RegExp(`^${escapeRegExp(base)}-(\\d{4})-(\\d{2})-(\\d{2})-.+${escapeRegExp(ext)}$`).exec(name);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const start = new Date(Date.UTC(year, month - 1, day));
  if (
    start.getUTCFullYear() !== year ||
    start.getUTCMonth() !== month - 1 ||
    start.getUTCDate() !== day
  ) {
    return null;
  }
  return Date.UTC(year, month - 1, day + 1);
}

export function sanitizeAuditMetadata(metadata: any): any {
  if (!metadata || typeof metadata !== "object") return metadata;
  if (Array.isArray(metadata)) {
    return metadata.map(item => sanitizeAuditMetadata(item));
  }
  const sanitized: Record<string, any> = {};
  for (const [k, v] of Object.entries(metadata)) {
    if (k === "jobId" && typeof v === "string" && /^\d{1,20}$/.test(v)) {
      // A remote job id (BioSig uses 12 to 16 digits) is not personal data, and the phone-number
      // pattern would hide it. The poll routes only accept digits, so only that shape is kept.
      sanitized[k] = v;
    } else if (typeof v === "string") {
      let clean = filterPII(v);
      if (k === "variant" || k === "originalNotation" || k === "mutation") {
        clean = anonymizeGenomicCoordinate(clean);
      } else if (k === "ip" || k === "clientIp" || k === "remoteAddress") {
        clean = hashClientIp(clean);
      }
      sanitized[k] = clean;
    } else if (typeof v === "object" && v !== null) {
      sanitized[k] = sanitizeAuditMetadata(v);
    } else {
      sanitized[k] = v;
    }
  }
  return sanitized;
}

export class AuditLogger {
  /** Resolved per call so tests can redirect the audit directory via `AUDIT_LOG_PATH`. */
  private static get logPath(): string {
    return resolveAuditLogPath();
  }
  public static failureCount = 0;

  static async log(action: string, metadata: any) {
    try {
      const now = new Date();
      const sanitizedMeta = sanitizeAuditMetadata(metadata);
      const entryObj = {
        timestamp: now.toISOString(),
        action,
        dataClassification: metadata?.dataClassification || "SYSTEM_EVENT",
        ...sanitizedMeta
      };
      const entryStr = JSON.stringify(entryObj);

      // Print to stdout durably for Cloud Logging ingestion
      console.log(`[AUDIT] ${entryStr}`);

      const targetPath = dailyAuditPath(this.logPath, now);
      await serializeAuditFileOp(async () => {
        const dir = path.dirname(targetPath);
        if (!fs.existsSync(dir)) {
          await fs.promises.mkdir(dir, { recursive: true });
        }
        await fs.promises.appendFile(targetPath, entryStr + "\n", "utf8");
      });
    } catch (err: any) {
      AuditLogger.failureCount++;
      console.error("[AuditLogger] Failed to write audit log:", err.message);
    }
  }

  static async logVariantQuery(action: string, metadata: {
    gene: string;
    variant: string;
    uniprotId?: string;
    acmgWeighting?: string;
    requestId?: string;
    hasDirections?: boolean;
    stream?: boolean;
    [key: string]: any;
  }) {
    return this.log(action, {
      dataClassification: "CLINICAL_DECISION_SUPPORT",
      retentionPolicy: "30_DAYS",
      consentTier: "CLINICAL_RESEARCH",
      ...metadata
    });
  }

  /**
   * Deletes whole audit log files older than maxAgeDays (default: 30 days).
   * Never rewrites or renames a file so concurrent processes sharing the folder cannot lose lines.
   */
  static async purgeExpiredLogs(maxAgeDays = 30): Promise<number> {
    const cutoffTime = Date.now() - (maxAgeDays * 24 * 60 * 60 * 1000);
    const { dir, base, ext } = auditFileParts(this.logPath);
    const legacyNames = new Set([`${base}${ext}`, `${base}.1${ext}`]);

    return serializeAuditFileOp(async () => {
      if (!fs.existsSync(dir)) return 0;
      let deletedCount = 0;
      const entries = await fs.promises.readdir(dir);
      for (const name of entries) {
        const filePath = path.join(dir, name);
        try {
          const dayEnd = dailyFileEndMs(name, base, ext);
          if (dayEnd !== null) {
            if (dayEnd <= cutoffTime) {
              await fs.promises.unlink(filePath);
              deletedCount++;
            }
            continue;
          }
          if (legacyNames.has(name)) {
            const stats = await fs.promises.stat(filePath);
            if (stats.mtimeMs < cutoffTime) {
              await fs.promises.unlink(filePath);
              deletedCount++;
            }
          }
        } catch (err: any) {
          console.warn(`[AuditLogger] Failed to purge expired audit log ${filePath}:`, err.message);
        }
      }
      return deletedCount;
    });
  }
}
