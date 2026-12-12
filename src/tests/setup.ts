import { afterAll, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

const directory = mkdtempSync(join(tmpdir(), "aiops-test-storage-"));
process.env.OPERATIONS_DATA_FILE = join(directory, "operations.json");
process.env.RCA_NOTIFICATION_DATA_FILE = join(directory, "notifications.json");
process.env.NAVIGATION_DATA_FILE = join(directory, "navigation.json");
process.env.PLATFORM_MODULES_DATA_FILE = join(directory, "modules.json");
const workspacePath = join(directory, "workspace.json");
process.env.AGENT_WORKSPACE_DATA_FILE = workspacePath;
afterEach(() => { rmSync(workspacePath, { force: true }); rmSync(workspacePath + ".tmp", { force: true }); });
afterAll(() => {
  if (!resolve(directory).startsWith(resolve(tmpdir()) + sep)) throw new Error("Unexpected test directory");
  rmSync(directory, { recursive: true, force: true });
});
