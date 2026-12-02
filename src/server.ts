import { createApp } from "./app/createApp.js";

const port = Number(process.env.PORT ?? 8000);
const host = process.env.HOST;
const app = createApp();

const onListening = () => {
  console.log(`AWS Platform AIOps Agent listening on http://127.0.0.1:${port}`);
};
if (host) app.listen(port, host, onListening);
else app.listen(port, onListening);
