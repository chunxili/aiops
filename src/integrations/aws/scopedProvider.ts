import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import type { UserIdentity } from "../../auth/identity.js";
import type { ToolDefinition } from "../../tools/definitions.js";
import { chatRequestSchema, type ChatRequest } from "../../schemas/agent.js";
import { callMcpTool } from "../../tools/mcpClient.js";
import type { AwsIdentity, AwsProvider } from "./provider.js";

const execute = promisify(execFile);
const bindingSchema = chatRequestSchema.shape.target.unwrap().extend({
  roleArn: z.string().regex(/^arn:aws(?:-[a-z]+)*:iam::\d{12}:role\/[\w+=,.@/-]+$/),
  region: z.string().regex(/^[a-z][a-z0-9-]+-\d+$/),
  logGroup: z.string().regex(/^[A-Za-z0-9_./#-]{1,512}$/),
  groups: z.array(z.string().min(1)).min(1),
  mcpUrl: z.string().url().optional(),
  deepWikiRepo: z.string().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/).optional(),
});
type Target = NonNullable<ChatRequest["target"]>;
type Binding = z.infer<typeof bindingSchema>;
type Credentials = { AccessKeyId: string; SecretAccessKey: string; SessionToken: string };
type LogEvent = { timestamp?: number; message?: string };
const clusterEvidence = z.object({
  name: z.string().max(100), status: z.string().max(40), version: z.string().max(20),
  issues: z.array(z.string().max(100)).max(20),
});
const logEvidence = z.object({
  sampled: z.number().int().min(0).max(40),
  start: z.number().int().nonnegative(),
  logGroup: z.string().max(512),
  counts: z.object({
    oom: z.number().int().min(0).max(40), probe: z.number().int().min(0).max(40),
    image: z.number().int().min(0).max(40), timeout: z.number().int().min(0).max(40),
    error: z.number().int().min(0).max(40),
  }),
});

export class AwsScopeError extends Error {
  constructor(message: string, readonly status: 400 | 403) { super(message); }
}

export class ScopedAwsProvider implements AwsProvider {
  private credentials?: Promise<Credentials>;

  constructor(private readonly binding: Binding) {}

  async identity(): Promise<AwsIdentity> {
    const { roleArn, region, account } = this.binding;
    return { accountId: roleArn.split(":")[4], accountName: account, roleArn, region };
  }

  async accounts(): Promise<AwsIdentity[]> {
    return [await this.identity()];
  }

  private async aws<T>(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<T> {
    try {
      const { stdout } = await execute("aws", [
        ...args, "--region", this.binding.region, "--output", "json", "--no-cli-pager",
        "--cli-connect-timeout", "4", "--cli-read-timeout", "8",
      ], { env, timeout: 15_000, maxBuffer: 2_000_000, windowsHide: true });
      return JSON.parse(stdout) as T;
    } catch {
      throw new Error("AWS 只读查询失败。请检查 CLI、跳板凭据、目标角色权限和区域。");
    }
  }

  private async scoped<T>(args: string[]): Promise<T> {
    this.credentials ??= this.aws<{ Credentials: Credentials }>([
      "sts", "assume-role", "--role-arn", this.binding.roleArn, "--role-session-name", "aiops-readonly",
      "--duration-seconds", "900",
    ]).then((result) => result.Credentials);
    const c = await this.credentials;
    return this.aws<T>(args, {
      ...process.env,
      AWS_ACCESS_KEY_ID: c.AccessKeyId,
      AWS_SECRET_ACCESS_KEY: c.SecretAccessKey,
      AWS_SESSION_TOKEN: c.SessionToken,
      AWS_MAX_ATTEMPTS: "2",
    });
  }

  async cluster() {
    if (this.binding.mcpUrl) {
      const result = clusterEvidence.parse(await callMcpTool(this.binding.mcpUrl, "eks_describe_cluster", {
        cluster: this.binding.cluster, region: this.binding.region,
      }));
      if (result.name !== this.binding.cluster) throw new Error("AWS MCP returned a different cluster.");
      return result;
    }
    const { cluster } = await this.scoped<{ cluster: { name: string; status: string; version: string; health?: { issues?: { code?: string }[] } } }>([
      "eks", "describe-cluster", "--name", this.binding.cluster,
    ]);
    const issues = (cluster.health?.issues ?? []).map(({ code }) => code).filter(Boolean);
    return { name: cluster.name, status: cluster.status, version: cluster.version, issues };
  }

  async logs(start = Date.now() - 30 * 60 * 1000) {
    if (this.binding.mcpUrl) {
      const result = logEvidence.parse(await callMcpTool(this.binding.mcpUrl, "cloudwatch_sample_logs", {
        logGroup: this.binding.logGroup, region: this.binding.region, start, limit: 40,
      }));
      if (result.logGroup !== this.binding.logGroup || result.start !== start) {
        throw new Error("AWS MCP returned a different log scope.");
      }
      return result;
    }
    const { events = [] } = await this.scoped<{ events?: LogEvent[] }>([
      "logs", "filter-log-events", "--log-group-name", this.binding.logGroup,
      "--start-time", String(start), "--limit", "40", "--no-paginate",
    ]);
    const counts: Record<string, number> = { oom: 0, probe: 0, image: 0, timeout: 0, error: 0 };
    for (const event of events) {
      const message = event.message ?? "";
      if (/oomkilled|out of memory/i.test(message)) counts.oom++;
      if (/probe failed|unhealthy/i.test(message)) counts.probe++;
      if (/imagepullbackoff|errimagepull/i.test(message)) counts.image++;
      if (/timeout|timed out/i.test(message)) counts.timeout++;
      if (/error|exception|fatal/i.test(message)) counts.error++;
    }
    return { sampled: events.length, start, logGroup: this.binding.logGroup, counts };
  }

  get deepWikiRepo(): string | undefined { return this.binding.deepWikiRepo; }
}

export function getLocalAwsMcpBinding() {
  const binding = bindingSchema.parse(JSON.parse(process.env.AIOPS_AWS_MCP_BINDING ?? "{}"));
  if (binding.mcpUrl) throw new Error("AIOPS_AWS_MCP_BINDING must use local AWS credentials.");
  return binding;
}

export function resolveAwsScope(target: Target | undefined, user: UserIdentity) {
  if (!target) throw new AwsScopeError("请选择目标 AWS 账号和 EKS 集群。", 400);
  const bindings = z.array(bindingSchema).parse(JSON.parse(process.env.AIOPS_AWS_TARGETS ?? "[]"));
  const matching = bindings.filter((item) => item.account === target.account && item.cluster === target.cluster);
  if (matching.length > 1) throw new Error("AIOPS_AWS_TARGETS contains a duplicate account and cluster.");
  const permitted = matching.find((item) => item.groups.some((group) => user.groups.includes(group)));
  if (!permitted) throw new AwsScopeError("当前用户无权查询该账号和集群。", 403);
  return new ScopedAwsProvider(permitted);
}

export function scopedAwsTools(provider: ScopedAwsProvider, definitions: ToolDefinition[]): ToolDefinition[] {
  const tools = definitions.flatMap<ToolDefinition>((definition) => {
    const { name, category } = definition.manifest;
    if (name === "query_cluster_status") return [{
      ...definition,
      handler: async () => {
        const data = await provider.cluster();
        return { tool: name, category, readonly: true, data,
          summary: `EKS ${data.name} is ${data.status}, Kubernetes ${data.version}. Health issue codes: ${data.issues.join(", ") || "none"}.` };
      },
    }];
    if (name === "query_logs") return [{
      ...definition,
      handler: async () => {
        const data = await provider.logs();
        return { tool: name, category, readonly: true, data,
          summary: `CloudWatch sampled ${data.sampled} events in a bounded page from the last 30 minutes. Signal counts: ${JSON.stringify(data.counts)}.` };
      },
    }];
    return [];
  });
  const repo = provider.deepWikiRepo;
  if (repo) tools.push({
    manifest: {
      name: "query_deepwiki_context", category: "ServiceCatalog", readOnly: true,
      description: "查询已批准仓库的公开文档，辅助判断启动、探针和配置问题。",
      phases: ["correlate"], examples: ["查看仓库文档", "查询探针配置"],
    },
    keywords: ["deepwiki", "仓库文档", "repository documentation"],
    handler: async () => {
      const output = await callMcpTool("https://mcp.deepwiki.com/mcp", "ask_question", {
        repoName: repo,
        question: "Summarize documented startup, health probes, runtime configuration, and relevant source file paths. Cite repository files where available.",
      });
      const text = z.string().trim().min(1).parse(output).slice(0, 4500);
      return { tool: "query_deepwiki_context", category: "ServiceCatalog", readonly: true,
        summary: `DeepWiki 仓库文档（${repo}，非线上证据）：${text}`, data: { repo, source: "deepwiki" } };
    },
  });
  return tools;
}
