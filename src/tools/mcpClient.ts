import { z } from "zod";

const envelope = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.number(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});
const toolResult = z.object({
  isError: z.boolean().optional(),
  structuredContent: z.unknown().optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
});

export async function callMcpTool(endpoint: string, name: string, args: Record<string, unknown>): Promise<unknown> {
  const url = new URL(endpoint);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash || url.search) {
    throw new Error("Invalid MCP endpoint.");
  }
  const signal = AbortSignal.timeout(15_000);
  let session: string | null = null;
  let version: string | undefined;
  async function send(method: string, params: object, id?: number) {
    const response = await fetch(url, {
      method: "POST", redirect: "error", signal,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(session ? { "Mcp-Session-Id": session } : {}),
        ...(version ? { "MCP-Protocol-Version": version } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    if (!response.ok) throw new Error(`MCP HTTP ${response.status}.`);
    session = response.headers.get("Mcp-Session-Id") ?? session;
    if (id === undefined) return;
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Empty MCP response.");
    const sse = response.headers.get("Content-Type")?.includes("text/event-stream");
    const decoder = new TextDecoder();
    let buffer = "";
    let bytes = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.value) bytes += chunk.value.byteLength;
        if (bytes > 512_000) throw new Error("MCP response exceeds limit.");
        buffer += decoder.decode(chunk.value, { stream: !chunk.done });
        if (!sse && !chunk.done) continue;
        const messages = sse ? buffer.split(/\r?\n\r?\n/) : [buffer];
        if (sse && !chunk.done) buffer = messages.pop() ?? "";
        for (const frame of messages) {
          const value = sse ? frame.split(/\r?\n/).filter(line => line.startsWith("data:"))
            .map(line => line.slice(5).trimStart()).join("\n") : frame;
          if (!value.trim()) continue;
          const parsed = envelope.safeParse(JSON.parse(value));
          if (!parsed.success || parsed.data.id !== id) continue;
          if (parsed.data.error !== undefined) throw new Error("MCP request failed.");
          return parsed.data.result;
        }
        if (chunk.done) throw new Error("Missing MCP response.");
      }
    } finally {
      void reader.cancel().catch(() => {});
    }
  }
  try {
    const initial = z.object({ protocolVersion: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).parse(await send("initialize", {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "aiops", version: "1.0" },
    }, 1));
    version = initial.protocolVersion;
    await send("notifications/initialized", {});
    const result = toolResult.parse(await send("tools/call", { name, arguments: args }, 2));
    if (result.isError) throw new Error("MCP tool failed.");
    return result.structuredContent ?? result.content?.filter(item => item.type === "text").map(item => item.text ?? "").join("\n");
  } finally {
    if (session) {
      void fetch(url, {
        method: "DELETE", redirect: "error", signal: AbortSignal.timeout(2_000),
        headers: { "Mcp-Session-Id": session, ...(version ? { "MCP-Protocol-Version": version } : {}) },
      }).catch(() => {});
    }
  }
}
