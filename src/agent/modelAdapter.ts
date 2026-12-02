import type { ChatRequest, ToolCall, ToolPlanStep } from "../schemas/agent.js";
import type { ToolRegistry } from "../tools/registry.js";

export interface ModelClient {
  complete(request: ChatRequest, registry: ToolRegistry, evidence?: ToolCall[]): Promise<string>;
  planTools?(message: string, registry: ToolRegistry): Promise<ToolPlanStep[]>;
}

async function collectEvidence(request: ChatRequest, registry: ToolRegistry): Promise<ToolCall[]> {
  const selected = registry.selectForMessage(request.message);
  const names = selected.length ? selected : registry.names().slice(0, 5);
  const calls: ToolCall[] = [];
  for (const name of names) calls.push({ name, result: await registry.run(name) });
  return calls;
}

export class MockModelClient implements ModelClient {
  async complete(request: ChatRequest, registry: ToolRegistry, evidence?: ToolCall[]): Promise<string> {
    const calls = evidence ?? await collectEvidence(request, registry);
    const summaries = calls.map(({ name, result }) => `${name}: ${result.summary}`);

    return [
      "Mock local OpenAI-compatible AIOps response.",
      "I correlated read-only AWS platform signals across the simulated accounts.",
      ...summaries,
    ].join(" ");
  }
}

export class OpenAICompatibleChatAdapter implements ModelClient {
  constructor(
    private readonly baseUrl: string,
    private readonly model: string,
    private readonly apiKey?: string,
    private readonly providerName = "local OpenAI-compatible model",
  ) {}

  async complete(request: ChatRequest, registry: ToolRegistry, evidence?: ToolCall[]): Promise<string> {
    const calls = evidence ?? await collectEvidence(request, registry);
    const toolContext = calls.map(({ name, result }) => ({
      tool: name, summary: result.summary, data: result.data,
    }));

    const response = await fetch(`${this.baseUrl.replace(/\/$/, "")}/v1/chat/completions`, {
      method: "POST",
      headers: {
        ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: this.model,
        messages: [
          {
            role: "system",
            content:
              "You are a read-only AWS AIOps Platform Agent. Use supplied tool context to diagnose, summarize impact, recommend safe next steps, and never claim to mutate AWS resources.",
          },
          {
            role: "user",
            content: `User request: ${request.message}\n\nRead-only tool context: ${JSON.stringify(toolContext)}`,
          },
        ],
        thinking: { type: "disabled" },
        temperature: 0.2,
      }),
    });

    if (!response.ok) {
      throw new Error(`${this.providerName} request failed with status ${response.status}.`);
    }

    const body = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = body.choices?.[0]?.message?.content;
    if (!content) {
      throw new Error(`${this.providerName} response did not include message content.`);
    }
    return content;
  }

  async planTools(message: string, registry: ToolRegistry): Promise<ToolPlanStep[]> {
    const response = await fetch(`${this.baseUrl.replace(/\/$/, "")}/v1/chat/completions`, {
      method: "POST",
      headers: {
        ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: this.model,
        messages: [
          {
            role: "system",
            content:
              "You are an AIOps tool planner. Return only strict JSON with shape {\"steps\":[{\"phase\":\"string\",\"tools\":[\"tool_name\"],\"reason\":\"string\"}]}. Use only listed tools. Prefer multi-tool plans when diagnosis requires correlation. Do not include write actions.",
          },
          {
            role: "user",
            content: JSON.stringify({
              userMessage: message,
              tools: registry.manifests(),
              allowedToolNames: registry.names(),
            }),
          },
        ],
        temperature: 0,
      }),
    });

    if (!response.ok) {
      throw new Error(`${this.providerName} planning request failed with status ${response.status}.`);
    }

    const body = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = body.choices?.[0]?.message?.content;
    if (!content) {
      throw new Error(`${this.providerName} planning response did not include message content.`);
    }
    return parseToolPlan(content);
  }
}

export class MiniMaxChatCompletionsAdapter extends OpenAICompatibleChatAdapter {
  constructor(
    apiKey: string,
    baseUrl = "https://api.minimax.io",
    model = "MiniMax-M3",
  ) {
    super(baseUrl, model, apiKey, "MiniMax");
  }
}

export class LocalOpenAICompatibleAdapter extends OpenAICompatibleChatAdapter {
  constructor(
    baseUrl = "http://127.0.0.1:11434",
    model = "qwen2.5",
    apiKey?: string,
  ) {
    super(baseUrl, model, apiKey, "local OpenAI-compatible model");
  }
}

export function getModelClient(): ModelClient {
  const provider = process.env.MODEL_PROVIDER ?? "local";
  if (provider === "local") {
    return new LocalOpenAICompatibleAdapter(
      process.env.LOCAL_MODEL_BASE_URL ?? "http://127.0.0.1:11434",
      process.env.LOCAL_MODEL_NAME ?? "qwen2.5",
      process.env.LOCAL_MODEL_API_KEY,
    );
  }

  if (provider === "minimax" && process.env.MINIMAX_API_KEY) {
    return new MiniMaxChatCompletionsAdapter(
      process.env.MINIMAX_API_KEY,
      process.env.MINIMAX_BASE_URL ?? "https://api.minimax.io",
      process.env.MINIMAX_MODEL ?? "MiniMax-M3",
    );
  }

  return new MockModelClient();
}

function parseToolPlan(content: string): ToolPlanStep[] {
  const trimmed = content.trim();
  const jsonText = trimmed.startsWith("```")
    ? trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")
    : trimmed;
  const parsed = JSON.parse(jsonText) as { steps?: ToolPlanStep[] };
  if (!Array.isArray(parsed.steps)) {
    return [];
  }
  return parsed.steps
    .filter((step) => step && typeof step.phase === "string" && Array.isArray(step.tools))
    .map((step) => ({
      phase: step.phase,
      tools: step.tools.filter((tool) => typeof tool === "string"),
      reason: typeof step.reason === "string" ? step.reason : "模型生成的工具计划。",
    }));
}
