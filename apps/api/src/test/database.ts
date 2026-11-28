import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaClient } from "@prisma/client";

const apiRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const prismaCli = createRequire(import.meta.url).resolve("prisma/build/index.js");

export type TestDatabase = {
  prisma: PrismaClient;
  reset: () => Promise<void>;
  destroy: () => Promise<void>;
};

export function createTestDatabase(): TestDatabase {
  const directory = mkdtempSync(join(tmpdir(), "guavabank-test-"));
  const url = `file:${join(directory, "test.db")}`;

  execFileSync(process.execPath, [prismaCli, "db", "push", "--skip-generate"], {
    cwd: apiRoot,
    env: { ...process.env, DATABASE_URL: url },
    stdio: "pipe"
  });

  const prisma = new PrismaClient({ datasourceUrl: url });

  return {
    prisma,
    async reset() {
      const tables = await prisma.$queryRaw<{ name: string }[]>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_prisma%'`;
      await prisma.$executeRawUnsafe("PRAGMA foreign_keys = OFF");
      for (const { name } of tables) await prisma.$executeRawUnsafe(`DELETE FROM "${name}"`);
      await prisma.$executeRawUnsafe("PRAGMA foreign_keys = ON");
    },
    async destroy() {
      await prisma.$disconnect();
      rmSync(directory, { recursive: true, force: true });
    }
  };
}
