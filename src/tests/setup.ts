import { afterAll, afterEach } from "vitest";
import { existsSync, readFileSync, mkdtempSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { closeWorkspaceDatabases, workspaceDatabase } from "../modules/workspaceDatabase.js";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

const directory = mkdtempSync(join(tmpdir(), "aiops-test-storage-"));
process.env.MODEL_PROVIDER = "mock";
process.env.OPERATIONS_DATA_FILE = join(directory, "operations.json");
process.env.RCA_NOTIFICATION_DATA_FILE = join(directory, "notifications.json");
process.env.NAVIGATION_DATA_FILE = join(directory, "navigation.json");
process.env.PLATFORM_MODULES_DATA_FILE = join(directory, "modules.json");
const testUrl = process.env.TEST_DATABASE_URL ?? (existsSync(".env.postgres.local") ? readFileSync(".env.postgres.local", "utf8").match(/^DATABASE_URL=(.+)$/m)?.[1].trim() : undefined);
if (!testUrl) throw new Error("Tests require a real PostgreSQL: run npm run db:local or set TEST_DATABASE_URL (dedicated test database).");
const schema = "test_agent_" + randomUUID().replaceAll("-", "");
process.env.DATABASE_URL = testUrl;
process.env.AGENT_DATABASE_SCHEMA = schema;
const database = workspaceDatabase(); await database.ready;
afterEach(async () => { await database.pool.query("TRUNCATE workspace_evaluations,workspace_turns,workspace_preferences,workspace_conversations,workspace_projects,workspace_deleted,workspace_imports RESTART IDENTITY CASCADE"); });
afterAll(async () => {
  await closeWorkspaceDatabases();
  const cleanup = new Pool({ connectionString: testUrl });
  try { if (!/^test_agent_[0-9a-f]{32}$/.test(schema)) throw new Error("Unexpected test schema"); await cleanup.query(`DROP SCHEMA "${schema}" CASCADE`); } finally { await cleanup.end(); }
  if (!resolve(directory).startsWith(resolve(tmpdir()) + sep)) throw new Error("Unexpected test directory");
  rmSync(directory, { recursive: true, force: true });
});
