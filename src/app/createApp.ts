import express from "express";
import { resolve } from "node:path";
import { getModelClient } from "../agent/modelAdapter.js";
import { AgentOrchestrator } from "../agent/orchestrator.js";
import { extractIdentity } from "../auth/identity.js";
import { ConversationAccessError, ConversationNotFoundError, conversationStore } from "../conversation/store.js";
import { demoScenarios, getDemoScenario } from "../demo/scenarios.js";
import { mapDeliveryError, registerDeliveryRoutes } from "../delivery/routes.js";
import { getAwsProvider } from "../integrations/aws/provider.js";
import { AwsScopeError, resolveAwsScope, scopedAwsTools } from "../integrations/aws/scopedProvider.js";
import { registerNavigation } from "../navigation/routes.js";
import { chatRequestSchema } from "../schemas/agent.js";
import { isReadOnlyViolation, ToolPermissionError, ToolRegistry, UnknownToolError } from "../tools/registry.js";
import { toolDefinitions } from "../tools/definitions.js";
import { registerOperations } from "../operations/routes.js";
import { registerAlertCenter } from "../operations/alertRoutes.js";
import { OperationsService } from "../operations/service.js";
import { registerModules } from "../modules/routes.js";
import { ModuleError, ModuleStore } from "../modules/store.js";
import { PlatformChat, platformChatSchema } from "../modules/chat.js";
import { streamPlatformChat } from "../modules/chatStream.js";
import { registerWorkspace } from "../modules/workspaceRoutes.js";

export function createApp() {
  if (process.env.AGENT_RUNTIME && !["legacy","dsh"].includes(process.env.AGENT_RUNTIME)) throw new Error("Unknown AGENT_RUNTIME");
  if (process.env.AGENT_RUNTIME === "dsh" && (process.env.NODE_ENV === "production" || process.env.AIOPS_AWS_MODE === "assume-role")) throw new Error("DSH pilot requires fake AWS and non-production mode");
  const app = express();
  registerNavigation(app);
  app.use(express.json());
  const operations = new OperationsService();
  registerOperations(app, operations);
  registerAlertCenter(app, operations);
  const moduleStore = new ModuleStore();
  registerModules(app, operations, moduleStore);
  const platformChat = new PlatformChat(moduleStore, getModelClient, undefined, operations);
  app.locals.workspace = platformChat.workspace;
  const liveAws = process.env.AIOPS_AWS_MODE === "assume-role";
  if (liveAws && process.env.AIOPS_TRUST_KEYCLOAK_PROXY !== "true") {
    throw new Error("Live AWS mode requires AIOPS_TRUST_KEYCLOAK_PROXY=true.");
  }
  if (process.env.AIOPS_TRUST_KEYCLOAK_PROXY === "true") {
    app.use(["/api/agent", "/api/tools", "/api/delivery", "/api/alerts"], (req, res, next) => {
      if (!req.header("x-user-id")?.trim()) {
        res.status(401).json({ detail: "请通过现有 Keycloak 网关登录。" });
        return;
      }
      next();
    });
  }
  const trustedIdentity = process.env.AIOPS_TRUST_KEYCLOAK_PROXY === "true";
  registerWorkspace(app, platformChat, moduleStore);

  app.get(["/", "/health"], (req, res) => {
    if (req.path === "/" && req.header("accept")?.includes("text/html")) {
      res.sendFile(resolve("public/navigation/index.html")); return;
    }
    res.json({
      service: "aws-platform-aiops-agent",
      status: "ok",
      entrypoint: "/api/agent/chat",
      docs: "OpenAPI docs can be added by the host TypeScript platform.",
    });
  });

  app.post(["/api/agent/chat", "/api/alerts/rca"], async (req, res, next) => {
    try {
      if (req.path === "/api/agent/chat" && req.body.channel === "platform") {
        if (req.header("sec-fetch-site") && !["same-origin", "none"].includes(req.header("sec-fetch-site")!)) { res.sendStatus(403); return; }
        const input = platformChatSchema.parse(req.body), identity = extractIdentity(req, trustedIdentity);
        if (req.header("accept")?.includes("text/event-stream")) { await streamPlatformChat(res, platformChat, input, identity); return; }
        const result = await platformChat.chat(input, identity);
        res.set("Cache-Control", "no-store").json(result); return;
      }
      const request = chatRequestSchema.parse(req.body);
      if (req.path === "/api/alerts/rca") request.request_type = "rca";
      const identity = extractIdentity(req, trustedIdentity);
      if (request.request_type === "rca" && !identity.modulePermissions.includes("AIOps")) {
        res.status(403).json({ detail: "RCA requires AIOps permission." });
        return;
      }
      const provider = liveAws ? resolveAwsScope(request.target, identity) : undefined;
      const registry = provider
        ? new ToolRegistry(provider, identity.modulePermissions, scopedAwsTools(provider, toolDefinitions), true)
        : new ToolRegistry(getAwsProvider(), identity.modulePermissions);
      const orchestrator = new AgentOrchestrator(getModelClient(), registry);
      res.json(await orchestrator.chat(request, identity, conversationStore));
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/agent/conversations", (req, res) => {
    const identity = extractIdentity(req);
    res.json({
      conversations: conversationStore.listForUser(identity).map((conversation) => ({
        id: conversation.id,
        title: conversation.title,
        messageCount: conversation.messages.length,
        deliveryChangeCount: conversation.deliveryChangeIds.length,
        updatedAt: conversation.updatedAt,
      })),
    });
  });

  app.get("/api/agent/conversations/:conversationId", (req, res, next) => {
    try {
      const identity = extractIdentity(req, trustedIdentity);
      const conversation = conversationStore.getForUser(identity, req.params.conversationId);
      res.json({
        id: conversation.id,
        title: conversation.title,
        messages: conversation.messages,
        runtime: conversation.runtime,
        toolCalls: conversation.toolCalls,
        findings: conversation.findings,
        analysisPlan: conversation.analysisPlan,
        deliveryChangeIds: conversation.deliveryChangeIds,
        updatedAt: conversation.updatedAt,
      });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/tools/:toolName", async (req, res, next) => {
    try {
      const identity = extractIdentity(req, trustedIdentity);
      const target = chatRequestSchema.shape.target.parse(
        liveAws ? { account: req.query.account, cluster: req.query.cluster } : undefined,
      );
      const provider = liveAws ? resolveAwsScope(target, identity) : undefined;
      const registry = provider
        ? new ToolRegistry(provider, identity.modulePermissions, scopedAwsTools(provider, toolDefinitions), true)
        : new ToolRegistry(getAwsProvider(), identity.modulePermissions);
      res.json(await registry.run(req.params.toolName));
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/demo/scenarios", (_req, res) => {
    res.json({ scenarios: demoScenarios });
  });

  app.get("/api/demo/scenarios/:scenarioId", (req, res) => {
    const scenario = getDemoScenario(req.params.scenarioId);
    if (!scenario) {
      res.status(404).json({ detail: `Demo scenario '${req.params.scenarioId}' was not found.` });
      return;
    }
    res.json(scenario);
  });

  registerDeliveryRoutes(app);

  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (error instanceof ModuleError) { res.status(error.status).json({ detail: error.message }); return; }
    if (error instanceof AwsScopeError) {
      res.status(error.status).json({ detail: error.message });
      return;
    }
    if (mapDeliveryError(error, res)) {
      return;
    }
    if (isReadOnlyViolation(error)) {
      res.status(403).json({ detail: error.message });
      return;
    }
    if (error instanceof UnknownToolError) {
      res.status(404).json({ detail: error.message });
      return;
    }
    if (error instanceof ToolPermissionError) {
      res.status(403).json({ detail: error.message });
      return;
    }
    if (error instanceof ConversationAccessError) {
      res.status(403).json({ detail: error.message });
      return;
    }
    if (error instanceof ConversationNotFoundError) {
      res.status(404).json({ detail: error.message });
      return;
    }
    if (error instanceof Error && error.name === "ZodError") {
      res.status(422).json({ detail: error.message });
      return;
    }
    res.status(500).json({ detail: error instanceof Error ? error.message : "Unexpected error" });
  });

  return app;
}
