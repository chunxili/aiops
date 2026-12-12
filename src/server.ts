import { createApp } from "./app/createApp.js";
import { closeWorkspaceDatabases } from "./modules/workspaceDatabase.js";
import { getModelClient } from "./agent/modelAdapter.js";
import { knowledgePack } from "./agent/knowledge.js";

const port = Number(process.env.PORT ?? 8000);
const host = process.env.HOST;
getModelClient(); // Validate internal-only model configuration before opening the port.
knowledgePack();
const app = createApp();
await app.locals.workspace.ready;
app.locals.notificationRetryScheduler?.start();

const onListening = () => {
  console.log(`AWS Platform AIOps Agent listening on http://127.0.0.1:${port}`);
};
const server = host ? app.listen(port, host, onListening) : app.listen(port, onListening);
function shutdown() {
  app.locals.notificationRetryScheduler?.stop();
  const deadline = setTimeout(() => process.exit(1), 15000); deadline.unref();
  server.close(() => { closeWorkspaceDatabases().then(() => { clearTimeout(deadline); process.exit(0); }).catch(() => process.exit(1)); });
}
process.once("SIGINT", shutdown); process.once("SIGTERM", shutdown);
