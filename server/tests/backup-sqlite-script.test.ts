/**
 * `deploy/backup-sqlite.sh`, run for real with stand-ins for `sqlite3` and `rclone`.
 *
 * A run that is killed must not leave a file that looks like a finished backup, and must not send an
 * uncompressed copy of a database to the offsite bucket.
 */
import fs from "fs";
import os from "os";
import path from "path";
import zlib from "zlib";
import { spawnSync } from "child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = path.join(process.cwd(), "deploy", "backup-sqlite.sh");
const hasBash = spawnSync("bash", ["-c", "command -v gzip"]).status === 0;

let root = "";

function write(relative: string, content: string, mode?: number): void {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, mode ? { mode } : undefined);
}

function runBackup() {
  // The stand-ins come first, then the system tools: on Windows the inherited PATH would find `find.exe`.
  const command = 'PATH="$PWD/bin:/usr/bin:/bin:$PATH" exec bash deploy/backup-sqlite.sh';
  return spawnSync("bash", ["-c", command], { cwd: root, encoding: "utf8" });
}

const backups = () => fs.readdirSync(path.join(root, "backups")).sort();

describe.skipIf(!hasBash)("SQLite backup script", () => {
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "mse-backup-"));
    write("deploy/backup-sqlite.sh", fs.readFileSync(SCRIPT, "utf8").replaceAll("\r\n", "\n"));
    write("data/analyses.sqlite", "live database");
    // `.backup '<path>'` is the second argument.
    write("bin/sqlite3", "#!/usr/bin/env bash\ntarget=\"${2#.backup \\'}\"\nprintf 'snapshot' > \"${target%\\'}\"\n", 0o755);
    write("bin/rclone", '#!/usr/bin/env bash\nif [ "$1" = listremotes ]; then echo "r2:"; exit 0; fi\nprintf \'%s\\n\' "$*" >> rclone.log\n', 0o755);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("produces one complete .gz per database and removes what a killed run left", () => {
    write("backups/accounts_20200101_000000.sqlite.tmp", "half a copy");
    write("backups/accounts_20200101_000000.sqlite.gz.tmp", "half a gzip");

    const run = runBackup();

    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    expect(backups()).toEqual([expect.stringMatching(/^analyses_\d{8}_\d{6}\.sqlite\.gz$/)]);
    expect(zlib.gunzipSync(fs.readFileSync(path.join(root, "backups", backups()[0]))).toString()).toBe("snapshot");
  });

  it("copies only compressed backups offsite", () => {
    runBackup();

    const copy = fs.readFileSync(path.join(root, "rclone.log"), "utf8").split("\n").find((line) => line.startsWith("copy "));
    expect(copy).toContain("--include *_*.sqlite.gz");
  });

  it("leaves no file with a backup's name when compression is cut off", () => {
    write("bin/gzip", '#!/usr/bin/env bash\nif [ "$1" = -c ]; then printf half; else printf half > "$2.gz"; fi\nexit 1\n', 0o755);

    expect(runBackup().status).not.toBe(0);

    expect(backups().filter((name) => name.endsWith(".sqlite.gz"))).toEqual([]);
  });
});
