import { existsSync,readFileSync } from "node:fs";
import { seedWorkspaceHistory } from "../modules/workspaceDemo.js";
import { closeWorkspaceDatabases } from "../modules/workspaceDatabase.js";
if(existsSync(".env.postgres.local")) for(const line of readFileSync(".env.postgres.local","utf8").split(/\r?\n/)) {const match=line.match(/^(DATABASE_URL|AGENT_DATABASE_SCHEMA|NAVIGATION_DEMO|MODEL_PROVIDER)=(.*)$/);if(match&&!process.env[match[1]])process.env[match[1]]=match[2];}
try {console.log(JSON.stringify(await seedWorkspaceHistory(process.argv[2]??"demo-alice")));} catch {console.error("History demo seed failed; enable local mock mode and use a demo user.");process.exitCode=1;} finally {await closeWorkspaceDatabases();}
