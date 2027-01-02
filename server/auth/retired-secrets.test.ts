import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accountsDb, closeAccountsDb, createUser, purgeRetiredSecrets } from "./store.ts";

beforeEach(() => closeAccountsDb());
afterEach(() => vi.unstubAllEnvs());

describe("purgeRetiredSecrets", () => {
  it("deletes saved tokens of a provider the app no longer calls and keeps the rest", () => {
    const user = createUser({ email: `r${Math.random()}@lab.org`, displayName: "R", passwordHash: null, role: "member", now: 1 }).id;
    const insert = accountsDb().prepare(
      "INSERT INTO user_secrets (user_id, kind, ciphertext, hint, updated_at) VALUES (?, ?, 'x', 'abcd', 1)"
    );
    insert.run(user, "huggingface");
    insert.run(user, "biohub");
    insert.run(user, "tamarind");
    insert.run(user, "japanfold");

    purgeRetiredSecrets(accountsDb());

    const kinds = accountsDb().prepare("SELECT kind FROM user_secrets WHERE user_id = ?").all(user) as { kind: string }[];
    expect(kinds.map((k) => k.kind)).toEqual(["japanfold"]);
  });

  it("is skipped when a paused standby opens the database the serving version still uses", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mse-retired-secrets-"));
    vi.stubEnv("ACCOUNTS_DB_PATH", path.join(dir, "accounts.sqlite"));
    vi.stubEnv("DEPLOYMENT_ROLE_PATH", path.join(dir, "role"));
    const secrets = () => (accountsDb().prepare("SELECT COUNT(*) AS n FROM user_secrets").get() as { n: number }).n;
    try {
      const user = createUser({ email: "r@lab.org", displayName: "R", passwordHash: null, role: "member", now: 1 }).id;
      accountsDb().prepare("INSERT INTO user_secrets (user_id, kind, ciphertext, hint, updated_at) VALUES (?, 'biohub', 'x', 'abcd', 1)").run(user);

      closeAccountsDb();
      vi.stubEnv("DEPLOYMENT_STANDBY", "true");
      expect(secrets()).toBe(1);

      closeAccountsDb();
      vi.stubEnv("DEPLOYMENT_STANDBY", "false");
      expect(secrets()).toBe(0);
    } finally {
      closeAccountsDb();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
