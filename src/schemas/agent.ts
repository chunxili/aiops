import { z } from "zod";

export const chatRequestSchema = z.object({
  request_type: z.enum(["chat", "rca"]).optional(),
  message: z.string().min(1),
  target: z.object({
    account: z.string().min(1).max(80),
    cluster: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/),
  }).strict().optional(),
  session_id: z.string().optional(),
  conversation_id: z.string().optional(),
});

export type ChatRequest = z.infer<typeof chatRequestSchema>;

export type ToolCall = {
  name: string;
  result: ToolResult;
  phase?: string;
  reason?: string;
};

export type AnalysisStep = {
  phase: string;
  tools: string[];
  reason: string;
  confidence?: number;
  planner?: "model" | "rule" | "system";
  signals?: string[];
};

export type ToolPlanStep = {
  phase: string;
  tools: string[];
  reason: string;
  confidence?: number;
};

export type AnalysisFinding = {
  severity: "info" | "warning" | "critical";
  title: string;
  detail: string;
  evidence: string[];
};

export type SelfHealingProposal = {
  title: string;
  summary: string;
  actionType: "create_ticket" | "trigger_pipeline" | "rollback_release" | "scale_service";
  target: string;
  parameters: Record<string, unknown>;
  rollbackPlan: string;
  requiresApproval: true;
};

export type ChatResponse = {
  runtime?: { engine: "dsh"; version: string; model: "internal-openai"; data: "mock"; root_session_id: string; events: { type: "status" | "delta"; text: string; agentId?: string }[] };
  investigation?: import("../agent/investigation.js").InvestigationMetadata;
  rca_report?: import("../agent/evidenceRca.js").RcaReport;
  answer: string;
  conversation_id?: string;
  needs_clarification?: boolean;
  clarification_question?: string;
  delivery_change_id?: string;
  tool_calls: ToolCall[];
  analysis_plan?: AnalysisStep[];
  findings?: AnalysisFinding[];
  self_healing_proposals?: SelfHealingProposal[];
};

export type ToolCategory = "Alert" | "FinOps" | "EKS" | "Resource" | "Log" | "AIOps" | "ServiceCatalog";

export type ToolResult = {
  tool: string;
  category: ToolCategory;
  readonly: true;
  summary: string;
  data: Record<string, unknown>;
};
