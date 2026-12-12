import { importWorkspaceFile } from "../modules/workspaceImport.js";
import { closeWorkspaceDatabases } from "../modules/workspaceDatabase.js";
import { existsSync, readFileSync } from "node:fs";
if(!process.env.DATABASE_URL && existsSync(".env.postgres.local")) for(const line of readFileSync(".env.postgres.local","utf8").split(/\r?\n/)) {
  const match=line.match(/^(DATABASE_URL|AGENT_DATABASE_SCHEMA)=(.*)$/); if(match && !process.env[match[1]]) process.env[match[1]]=match[2];
}
try {
  const path=process.argv[2]; if(!path) throw new Error("Usage: npm run migrate:workspace -- path/to/.agent-workspace.json");
  console.log(JSON.stringify(await importWorkspaceFile(path)));
} catch { console.error("Workspace import failed. No partial data was committed; check source format, database availability and conflicting IDs. Source file was not modified."); process.exitCode=1; }
finally { await closeWorkspaceDatabases(); }
