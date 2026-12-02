import express from "express";
import { getLocalAwsMcpBinding, ScopedAwsProvider } from "./scopedProvider.js";

const binding = getLocalAwsMcpBinding();
const app = express();
app.use(express.json({ limit: "8kb" }));
app.post("/mcp", async (req, res) => {
  if (req.header("origin") || !["127.0.0.1", "localhost"].includes(req.hostname)) {
    return res.sendStatus(403);
  }
  const { jsonrpc, id, method, params } = req.body ?? {};
  const reply = (result: unknown) => res.json({ jsonrpc: "2.0", id, result });
  const fail = (code: number, message: string) => res.json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
  if (jsonrpc !== "2.0") return fail(-32600, "Invalid MCP request.");
  if (method === "notifications/initialized") return res.sendStatus(202);
  if (method === "initialize") {
    return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "aiops-aws-readonly", version: "1.0" } });
  }
  if (method === "tools/list") {
    return reply({ tools: [
      { name: "eks_describe_cluster", inputSchema: { type: "object", properties: { cluster: { type: "string" }, region: { type: "string" } }, required: ["cluster", "region"] } },
      { name: "cloudwatch_sample_logs", inputSchema: { type: "object", properties: { logGroup: { type: "string" }, region: { type: "string" }, start: { type: "integer" }, limit: { type: "integer" } }, required: ["logGroup", "region", "start", "limit"] } },
    ] });
  }
  if (method !== "tools/call") return fail(-32601, "MCP method unavailable.");
  const args = params?.arguments;
  if (args?.region !== binding.region) return fail(-32602, "Target is outside the configured scope.");
  const provider = new ScopedAwsProvider(binding);
  try {
    let evidence: unknown;
    if (params.name === "eks_describe_cluster" && args.cluster === binding.cluster) {
      evidence = await provider.cluster();
    } else if (params.name === "cloudwatch_sample_logs" && args.logGroup === binding.logGroup &&
      args.limit === 40 && Number.isInteger(args.start) && args.start >= Date.now() - 31 * 60_000 && args.start <= Date.now()) {
      evidence = await provider.logs(args.start);
    } else {
      return fail(-32602, "Tool or target is outside the configured scope.");
    }
    return reply({ content: [], structuredContent: evidence });
  } catch {
    return reply({ isError: true, content: [{ type: "text", text: "AWS read-only query failed." }] });
  }
});

const port = Number(process.env.AIOPS_AWS_MCP_PORT ?? 5051);
app.listen(port, "127.0.0.1", () => console.log(`AIOps AWS MCP listening on http://127.0.0.1:${port}/mcp`));
