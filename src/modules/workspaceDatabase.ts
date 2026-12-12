import { Pool, type PoolClient } from "pg";
import { ModuleError } from "./store.js";

const connections = new Map<string, { pool: Pool; ready: Promise<void> }>();
export function workspaceDatabase() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required for Agent Chat PostgreSQL storage. Run npm run db:local for a local demo.");
  const schema = process.env.AGENT_DATABASE_SCHEMA ?? "aiops_agent";
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(schema)) throw new Error("Invalid AGENT_DATABASE_SCHEMA");
  const key = url + "|" + schema;
  let connection = connections.get(key);
  if (!connection) {
    const pool = new Pool({ connectionString: url, max: 12, connectionTimeoutMillis: 5000, idleTimeoutMillis: 10000, options: `-c search_path=${schema}`, application_name: "aiops-agent-workspace" });
    pool.on("error", () => { console.error("Agent workspace PostgreSQL connection interrupted."); });
    const ready = initialize(pool, schema); ready.catch(() => {});
    connection = { pool, ready }; connections.set(key, connection);
  }
  return connection;
}
async function initialize(pool: Pool, schema: string) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [schema + ":workspace-migration"]);
    await client.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    await client.query("CREATE TABLE IF NOT EXISTS workspace_migrations (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    if (!(await client.query("SELECT 1 FROM workspace_migrations WHERE version=1")).rowCount) {
      await client.query(`
        CREATE TABLE workspace_projects (owner text NOT NULL, id text NOT NULL, title text NOT NULL, PRIMARY KEY(owner,id), UNIQUE(owner,title));
        CREATE TABLE workspace_conversations (owner text NOT NULL, id text NOT NULL, title text NOT NULL, project_id text, alert_id text,
          session jsonb NOT NULL DEFAULT '{"scope":[],"message":""}', updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(owner,id),
          FOREIGN KEY(owner,project_id) REFERENCES workspace_projects(owner,id));
        CREATE INDEX workspace_conversations_recent ON workspace_conversations(owner,updated_at DESC);
        CREATE TABLE workspace_turns (owner text NOT NULL, conversation_id text NOT NULL, request_id text NOT NULL, position bigserial,
          input text NOT NULL, question text NOT NULL, status text NOT NULL CHECK(status IN ('running','completed','interrupted','failed')),
          result jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now(), worker_id text, lease_until timestamptz,
          PRIMARY KEY(owner,conversation_id,request_id), FOREIGN KEY(owner,conversation_id) REFERENCES workspace_conversations(owner,id) ON DELETE CASCADE);
        CREATE INDEX workspace_turns_history ON workspace_turns(owner,conversation_id,position);
        CREATE UNIQUE INDEX workspace_one_running_turn ON workspace_turns(owner,conversation_id) WHERE status='running';
        CREATE TABLE workspace_preferences (owner text PRIMARY KEY, selected_id text, FOREIGN KEY(owner,selected_id) REFERENCES workspace_conversations(owner,id));
        CREATE TABLE workspace_deleted (owner text NOT NULL, id text NOT NULL, PRIMARY KEY(owner,id));
        CREATE TABLE workspace_imports (checksum text PRIMARY KEY, imported_at timestamptz NOT NULL DEFAULT now(), counts jsonb NOT NULL);
      `);
      for (const table of ["workspace_projects", "workspace_conversations", "workspace_turns", "workspace_preferences", "workspace_deleted"]) {
        await client.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY; ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
          CREATE POLICY workspace_owner ON ${table} USING(owner=current_setting('aiops.owner',true)) WITH CHECK(owner=current_setting('aiops.owner',true));`);
      }
      await client.query("INSERT INTO workspace_migrations(version) VALUES(1)");
    }
    if (!(await client.query("SELECT 1 FROM workspace_migrations WHERE version=2")).rowCount) {
      await client.query("CREATE INDEX workspace_conversations_cursor ON workspace_conversations(owner,updated_at DESC,id DESC); CREATE INDEX workspace_conversations_project_cursor ON workspace_conversations(owner,project_id,updated_at DESC,id DESC); CREATE INDEX workspace_conversations_alert ON workspace_conversations(owner,alert_id)");
      await client.query("INSERT INTO workspace_migrations(version) VALUES(2)");
    }
    if (!(await client.query("SELECT 1 FROM workspace_migrations WHERE version=3")).rowCount) {
      await client.query("CREATE TABLE workspace_evaluations(owner text PRIMARY KEY, report jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now()); ALTER TABLE workspace_evaluations ENABLE ROW LEVEL SECURITY; ALTER TABLE workspace_evaluations FORCE ROW LEVEL SECURITY; CREATE POLICY workspace_owner ON workspace_evaluations USING(owner=current_setting('aiops.owner',true)) WITH CHECK(owner=current_setting('aiops.owner',true)); INSERT INTO workspace_migrations(version) VALUES(3)");
    }
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}
export async function workspaceTransaction<T>(owner: string, work: (client: PoolClient) => Promise<T>, database = workspaceDatabase()) {
  const { pool, ready } = database;
  try { await ready; } catch { throw new ModuleError("PostgreSQL 暂不可用，请稍后重试；不会退回本地文件",503); }
  const client = await pool.connect().catch(() => { throw new ModuleError("PostgreSQL 连接失败，请稍后重试",503); });
  try { await client.query("BEGIN"); await client.query("SELECT set_config('aiops.owner',$1,true)", [owner]); const result = await work(client); await client.query("COMMIT"); return result; }
  catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    const code = (error as {code?:string})?.code;
    if(code==="23505") throw new ModuleError("记录已存在或会话正在分析，请刷新后重试",409);
    if(code==="23503") throw new ModuleError("关联项目或会话不存在或不属于当前用户",404);
    if(code==="40001" || code==="40P01") throw new ModuleError("数据正在被更新，请重试",409);
    if(code?.startsWith("08") || code==="ECONNREFUSED" || code==="57P01") throw new ModuleError("PostgreSQL 连接已中断，请重试",503);
    throw error;
  }
  finally { client.release(); }
}
export async function closeWorkspaceDatabases() { const values = [...connections.values()]; connections.clear(); await Promise.all(values.map(async item => { await item.ready.catch(() => {}); await item.pool.end(); })); }
