# AWS Platform AIOps Agent

> 新增可选 [DSH 内部模型试点](docs/dsh-pilot.md)：官方 DSH 主 Agent 根据内部 OpenAI 兼容模型的 tool calls 选择直接查询、集群诊断 Agent 和原生 Skills；复用原工具注册、导航、PostgreSQL 会话和变更审批。`AGENT_RUNTIME=dsh` 启用，AWS 仍为假数据；缺少模型配置时明确报错，不使用固定模型响应。

> 当前实现：只支持内部自建模型（或显式非生产 mock）。Agent Chat 与告警中心共用有预算的动态调查链；不再新增独立运行中心菜单。运行概览、知识包和评测位于 Agent Chat 页面内，RCA 轨迹位于告警中心。数据库诊断、告警降噪和变更评审使用假数据。详见 [共享调查与治理说明](docs/shared-investigation.md)。本文早期 MiniMax/兼容层选型说明仅为历史背景，不代表仍允许外部模型。

这是一个面向 AWS 平台运维场景的 AIOps Agent。项目采用 TypeScript + LangGraph.js，目标是兼容既有的 Backstage + TypeScript + React AIOps 平台，让原平台能力和后续扩展能力可以持续接入 Agent。

前端稳定入口只有一个：

```text
POST /api/agent/chat
```

当前版本连接内部 OpenAI-compatible 大模型接口；仅非生产演示可显式使用 mock 模型。AWS 账号由 `MockAwsProvider` 模拟。

## 总体架构

```mermaid
flowchart LR
  User["用户"] --> UI["Backstage React 插件"]
  UI -->|POST /api/agent/chat| API["TypeScript Express API"]
  API --> Orchestrator["AgentOrchestrator"]
  Orchestrator --> Runtime["Claude-SDK-shaped Runtime"]
  Runtime --> Planner["LangGraph AnalysisPlanner"]
  Planner --> Registry["ToolRegistry"]
  Registry --> Tools["只读 AIOps 工具集"]
  Tools --> AWS["模拟 AWS Provider"]
  Runtime --> Model["Local OpenAI-compatible Model Adapter"]
  Model --> Answer["分析结论"]
  Planner --> Findings["根因发现 / 自愈建议"]
  Registry --> Evidence["结构化工具证据"]
  Answer --> UI
  Evidence --> UI
  Findings --> UI
```

## 代码结构

```text
src/app/              Express 应用和 HTTP 路由
src/agent/            Agent Runtime、LangGraph 动态分析 Planner、本地 OpenAI-compatible 模型适配器
src/tools/            只读工具：AIOps、Alert、FinOps、EKS、Resource、Log
src/integrations/aws/ 模拟 AWS 账号 Provider，后续接 AssumeRole
src/schemas/          Zod 请求校验和 TypeScript 响应类型
src/tests/            API、工具、只读 Guard 测试
docs/                 架构和 Backstage 集成说明
```

## 运行方式

```bash
npm install
npm run dev
```

构建和生产方式运行：

```bash
npm run build
npm start
```

示例请求：

```bash
curl -X POST http://127.0.0.1:8000/api/agent/chat \
  -H "Content-Type: application/json" \
  -d '{"message":"查看本月费用、EKS 集群状态、日志、告警和 AIOps 总结"}'
```

## 环境变量

| 变量 | 是否必需 | 说明 |
| --- | --- | --- |
| `MODEL_PROVIDER` | 否 | 模型提供方：`local`、`minimax`、`mock`，默认 `local`。 |
| `LOCAL_MODEL_BASE_URL` | 否 | 本地 OpenAI-compatible API 地址，默认 `http://127.0.0.1:11434`。 |
| `LOCAL_MODEL_NAME` | 否 | 本地模型名，默认 `qwen2.5`。 |
| `LOCAL_MODEL_API_KEY` | 否 | 本地模型如果需要鉴权则配置；Ollama 等通常可留空。 |
| `MINIMAX_API_KEY` | 否 | 当 `MODEL_PROVIDER=minimax` 时使用。 |
| `MINIMAX_BASE_URL` | 否 | MiniMax API 地址，默认 `https://api.minimax.io`。 |
| `MINIMAX_MODEL` | 否 | MiniMax 模型名，默认 `MiniMax-M3`。 |
| `AWS_ROLE_ARN` | 否 | 后续真实 AWS AssumeRole 使用；当前 mock provider 不使用。 |
| `AWS_REGION` | 否 | AWS 区域，mock provider 默认 `us-east-1`。 |
| `PORT` | 否 | HTTP 端口，默认 `8000`。 |
| `SERVICE_CATALOG_SOURCE` | 否 | 服务目录来源：`mock`、`backstage`、`cmdb`，默认 `mock`。 |
| `BACKSTAGE_CATALOG_URL` | 否 | 当 `SERVICE_CATALOG_SOURCE=backstage` 时使用，例如 Backstage Catalog API 的 `/api/catalog` 地址。 |
| `CMDB_SERVICE_CATALOG_URL` | 否 | 当 `SERVICE_CATALOG_SOURCE=cmdb` 时使用，要求返回 `ServiceMetadata[]` 或 `{ "services": ServiceMetadata[] }`。 |

## Agent 调用链路

```mermaid
sequenceDiagram
  participant U as 用户
  participant B as Backstage React
  participant A as /api/agent/chat
  participant R as Claude SDK 形态 Runtime
  participant P as AnalysisPlanner
  participant T as ToolRegistry
  participant M as Local OpenAI Adapter

  U->>B: 输入自然语言问题
  B->>A: POST message
  A->>R: 创建 Agent 请求
  R->>P: LangGraph 规划多步骤分析链路
  P->>T: detect：查告警/异常信号
  T-->>P: 返回第一批证据
  P->>T: correlate：查集群/日志/资源
  T-->>P: 返回关联证据
  P->>T: diagnose：查诊断/Runbook
  T-->>P: 返回根因和处置建议
  P-->>R: analysis_plan + findings + self_healing_proposals
  R->>M: 发送用户问题 + 工具上下文到 /v1/chat/completions
  M-->>R: 返回分析结论
  R-->>A: answer + tool_calls + findings
  A-->>B: 返回聊天响应和证据
  B-->>U: 展示结论、证据、表格或 JSON
```

## 用户身份、权限与对话管理

当前版本已经实现 Keycloak-compatible 的第一阶段接入：Backstage 调用 Agent 时可以通过请求头传入用户身份、角色、组和模块权限。生产环境可以把这一层替换成真正的 Keycloak token 校验或 introspection。

本地模拟请求头：

```text
x-user-id: alice
x-user-name: alice
x-user-roles: sre,platform
x-user-groups: platform-team
x-module-permissions: Alert,EKS,Log,AIOps,Delivery
```

权限和会话隔离链路：

```mermaid
flowchart LR
  Backstage["Backstage + Keycloak Token"] --> Agent["AIOps Agent API"]
  Agent --> Identity["Identity Extractor"]
  Identity --> Permissions["模块权限"]
  Permissions --> Registry["ToolRegistry 权限过滤"]
  Identity --> Conversation["用户独立 Conversation Store"]
  Conversation --> History["历史消息 / 工具调用 / Findings / Delivery Changes"]
```

已实现会话接口：

```text
POST /api/agent/chat
GET  /api/agent/conversations
GET  /api/agent/conversations/:conversationId
```

## Demo 场景库

当前版本已经内置 demo 场景库，方便在没有公司真实数据源的情况下演示完整 AIOps Agent 能力。场景重点放在故障查询、故障分析和用户基础查询，包括平台 API 5xx、EKS Pending Pod、自愈建议、本月成本突增、集群状态查询、资源库存查询和 Keycloak 风格权限隔离。

接口：

```text
GET /api/demo/scenarios
GET /api/demo/scenarios/:scenarioId
```

每个场景包含：

```text
id
title
category
userMessage
expectedTools
expectedFindings
highlights
followUp
```

演示链路：

```mermaid
flowchart LR
  Scenario["Demo Scenario"] --> Message["userMessage"]
  Message --> Chat["POST /api/agent/chat"]
  Chat --> Plan["analysis_plan"]
  Chat --> Tools["tool_calls"]
  Chat --> Findings["findings"]
  Chat --> Delivery["delivery_change / verification"]
```

行为约束：

- 每个用户只能访问自己的 `conversation_id`。
- `ToolRegistry` 会按 `x-module-permissions` 过滤用户可见工具。
- 没有模块权限的工具不会进入模型规划上下文，也不能被直接执行。
- 对话历史保存用户消息、Agent 回复、工具调用、findings 和交付变更引用。

## 多轮澄清与非只读变更

Agent 已经支持基础多轮澄清。遇到写操作但缺少目标对象时，不会直接执行，也不会立即创建变更，而是返回澄清问题。

示例：

```text
用户：帮我设置 WAF 黑名单
Agent：这个操作涉及变更。请补充目标对象，例如要加入 WAF 黑名单的 IP、服务名、环境，以及变更原因。
用户：IP 是 203.0.113.10，生产环境，原因是恶意扫描
Agent：生成待审批 WAF 黑名单变更计划
```

写操作处理规则：

```mermaid
flowchart TD
  Request["用户请求"] --> Intent["识别是否写操作"]
  Intent -->|只读| Read["LangGraph + Read Tools"]
  Intent -->|写操作但信息不足| Ask["返回澄清问题"]
  Ask --> NextTurn["同 conversation_id 下一轮补充"]
  NextTurn --> Intent
  Intent -->|写操作且信息完整| Permission["检查 Delivery 权限"]
  Permission -->|无权限| Deny["拒绝创建变更"]
  Permission -->|有权限| Change["创建待审批 Delivery Change"]
  Change --> Approval["审批后才能执行"]
```

当前已支持的写操作变更类型：

- `update_waf_blacklist`
- `scale_service`
- `rollback_release`

## 轻量 CMDB / Service Catalog

当前版本已经实现轻量 Service Catalog，用来给 Agent 提供“服务地图”。它不是简单关键词表，而是结构化服务元数据 + 别名匹配 + 依赖关系。

代码层已经抽象成 `ServiceCatalogProvider`，默认使用 mock 数据，本地可直接运行；生产环境可以通过环境变量切换到 Backstage Catalog 或 HTTP CMDB：

```bash
# 默认本地模拟
SERVICE_CATALOG_SOURCE=mock

# 接 Backstage Catalog
SERVICE_CATALOG_SOURCE=backstage
BACKSTAGE_CATALOG_URL=https://backstage.example.com/api/catalog

# 接公司内部 CMDB
SERVICE_CATALOG_SOURCE=cmdb
CMDB_SERVICE_CATALOG_URL=https://cmdb.example.com/api/aiops/services
```

Provider 结构：

```mermaid
flowchart LR
  Agent["AIOps Agent"] --> Catalog["ServiceCatalog"]
  Catalog --> Provider["ServiceCatalogProvider"]
  Provider --> Mock["MockServiceCatalogProvider"]
  Provider --> Backstage["BackstageServiceCatalogProvider"]
  Provider --> CMDB["HttpCmdbServiceCatalogProvider"]
  Backstage --> Entity["Backstage Component Entity"]
  CMDB --> Metadata["ServiceMetadata JSON"]
```

Service Catalog 记录：

```text
service id / name
aliases
owner / team
environment
cluster
namespace
logGroup
dashboard
approvalPolicy
runbooks
dependencies
permissions
```

查询工具：

```text
query_service_context
```

服务定位链路：

```mermaid
flowchart LR
  User["用户：平台服务 5xx 异常"] --> Resolver["Service Catalog Resolver"]
  Resolver --> Match["匹配 platform-api"]
  Match --> Runtime["prod: platform-prod / payments namespace"]
  Match --> Owner["owner: payments-team"]
  Match --> Logs["logGroup: payment-api"]
  Match --> Deps["依赖：order-api / redis / rds"]
  Runtime --> Planner["LangGraph Planner"]
  Owner --> Approval["审批策略"]
  Logs --> Planner
  Deps --> Planner
```

这样用户不需要准确说出 namespace、log group 或 dashboard。Agent 会先用服务地图定位上下文，再决定调用哪些工具协同分析。

## 连接本地大模型

本项目默认按 OpenAI-compatible 接口连接本地大模型。只要你的本地模型服务提供：

```text
POST /v1/chat/completions
```

就可以直接接入，例如 Ollama、vLLM、LM Studio、LocalAI 或公司内部网关。

环境变量示例：

```bash
MODEL_PROVIDER=local
LOCAL_MODEL_BASE_URL=http://127.0.0.1:11434
LOCAL_MODEL_NAME=qwen2.5
LOCAL_MODEL_API_KEY=
```

如果你的本地服务地址已经包含 `/v1`，这里不要重复写 `/v1`，代码会自动拼接 `/v1/chat/completions`。

调用关系：

```mermaid
flowchart LR
  Runtime["Claude SDK 形态 Runtime"] --> Adapter["LocalOpenAICompatibleAdapter"]
  Adapter --> Endpoint["本地 /v1/chat/completions"]
  Endpoint --> LLM["本地大模型"]
  Runtime --> Tools["只读工具上下文"]
  Tools --> Adapter
```

切换到 mock 模型：

```bash
MODEL_PROVIDER=mock
```

切换到 MiniMax：

```bash
MODEL_PROVIDER=minimax
MINIMAX_API_KEY=你的 MiniMax Key
MINIMAX_MODEL=MiniMax-M3
MINIMAX_BASE_URL=https://api.minimax.io
```

## AIOps 工具能力

所有工具都是只读工具，并返回统一结构化 JSON。

```mermaid
mindmap
  root((AIOps Agent Tools))
    Alert
      query_alerts
      告警概览
      影响服务
    FinOps
      query_service_cost
      本月费用
      服务成本拆分
    EKS
      query_cluster_status
      集群状态
      节点和 Pod 状态
    Resource
      query_resource_inventory
      EC2/RDS/S3 资源统计
    Log
      query_logs
      错误日志
      关键事件
    AIOps
      query_incident_diagnosis
      query_cost_anomalies
      query_runbook_recommendations
      query_aiops_summary
```

核心平台工具：

- `query_alerts`
- `query_service_cost`
- `query_cluster_status`
- `query_resource_inventory`
- `query_logs`

AIOps 关联分析工具：

- `query_incident_diagnosis`
- `query_cost_anomalies`
- `query_runbook_recommendations`
- `query_aiops_summary`

## 动态多功能联动分析

Agent 已经实现基于 LangGraph.js 的 `AnalysisPlanner`，不再只是一次性调用单个工具。它会先让本地 OpenAI-compatible 大模型基于工具描述生成结构化工具计划，然后由 LangGraph 校验、过滤越权/不存在的工具并执行；如果本地模型不可用或输出无效，会回退到规则计划。

异常分析默认链路：

```mermaid
flowchart LR
  Input["用户：集群异常/告警/错误"] --> LLMPlan["本地模型生成工具计划"]
  LLMPlan --> Validate["LangGraph 校验工具名和只读边界"]
  Validate --> Plan["plan_intent"]
  Plan --> Execute["execute_tools"]
  Execute --> Findings["derive_findings"]
  Findings --> Heal["propose_self_healing"]
```

LangGraph 节点职责：

| 节点 | 作用 |
| --- | --- |
| `plan_intent` | 优先让本地大模型基于 Tool Manifest 识别用户意图并生成多阶段工具计划 |
| `execute_tools` | 按计划执行单工具或多工具协同分析 |
| `derive_findings` | 从工具证据中推导异常、根因和影响面 |
| `propose_self_healing` | 生成需要审批的自愈/交付建议 |

返回结果会包含：

```text
analysis_plan             多步骤分析计划
tool_calls                每一步调用过的工具和证据
findings                  Agent 推导出的发现和根因假设
self_healing_proposals    后续自愈/交付建议，必须审批后才能执行
```

每个 `analysis_plan` 步骤现在还会带规划可解释字段：

```json
{
  "phase": "correlate",
  "tools": ["query_cluster_status", "query_logs"],
  "reason": "用户描述服务异常，需要关联集群状态和日志。",
  "confidence": 0.84,
  "planner": "model",
  "signals": ["service:payment-api", "intent:incident", "mode:multi-tool"]
}
```

字段含义：

- `confidence`：工具规划置信度，表示“这一步工具选择是否充分”，不是根因结论置信度。
- `planner`：计划来源，`model` 表示本地模型生成，`rule` 表示规则兜底，`system` 表示系统安全补充。
- `signals`：服务命中、意图类型、多工具协作等可解释信号。

项目还新增了离线规划评测模块 `src/agent/planningEvaluation.ts`，用于把真实历史问题整理成评测集，检查 Agent 是否选中了预期工具。例如“平台服务 5xx 异常”必须覆盖服务目录、告警、日志、集群和根因诊断工具；“本月费用异常”必须覆盖费用、资源和成本异常工具。

自愈建议只生成计划，不会直接改生产环境。真正执行仍然要进入 `/api/delivery/changes` 审批和审计流程。

工具计划格式：

```json
{
  "steps": [
    {
      "phase": "correlate",
      "tools": ["query_cluster_status", "query_logs"],
      "reason": "用户描述服务异常，需要关联集群状态和日志。"
    }
  ]
}
```

本地模型只能选择已注册工具。不存在的工具、写操作或用户无权限工具会被后端过滤，不能直接执行。

内部验证路由是 `/api/tools/{tool_name}`。Backstage 前端正常只调用 `/api/agent/chat`。

## Backstage 集成方式

```mermaid
flowchart TB
  subgraph Backstage["既有 Backstage + React 平台"]
    Page["AIOps Chat Page"]
    Widget["现有资源/费用/告警组件"]
    Client["Agent API Client"]
  end

  subgraph Agent["TypeScript AIOps Agent 服务"]
    Chat["/api/agent/chat"]
    Runtime["Agent Runtime"]
    Registry["ToolRegistry"]
  end

  Page --> Client
  Widget --> Client
  Client --> Chat
  Chat --> Runtime
  Runtime --> Registry
  Registry --> Result["ToolResult"]
  Result --> Client
```

Backstage 插件建议渲染：

- `answer`：展示为 Agent 回复。
- `tool_calls`：展示为可展开证据面板。
- `result.summary`：展示为简短证据摘要。
- `result.data`：按领域渲染成表格、JSON、卡片或原有 AIOps 组件。

## 后续扩展方式

后续要把原 AIOps 平台能力或新能力接入 Agent，按下面流程即可：

```mermaid
flowchart LR
  Feature["已有或新增 AIOps 功能"] --> Wrapper["封装成只读 Tool 函数"]
  Wrapper --> Shape["返回 ToolResult"]
  Shape --> Definition["新增 ToolDefinition"]
  Definition --> Catalog["src/tools/definitions.ts"]
  Catalog --> Registry["ToolRegistry 自动注册"]
  Registry --> Tests["补测试和评测样例"]
  Tests --> Agent["Agent 自动具备新能力"]
```

当前已经实现自动注册：`ToolRegistry` 会从 `src/tools/definitions.ts` 读取工具定义，自动生成工具列表、模型可见 manifest、关键词兜底选择和执行 handler。也就是说，新增 demo 能力时不需要在 registry、manifest、关键词表三处重复维护。

新增工具只需要提供一个 `ToolDefinition`：

```ts
type ToolDefinition = {
  manifest: {
    name: string;
    category: "Alert" | "FinOps" | "EKS" | "Resource" | "Log" | "AIOps" | "ServiceCatalog";
    description: string;
    readOnly: true;
    examples: string[];
    phases: string[];
  };
  keywords: string[];
  handler: (provider: AwsProvider) => Promise<ToolResult>;
};
```

工具返回结构保持统一：

```ts
type ToolResult = {
  tool: string;
  category: "Alert" | "FinOps" | "EKS" | "Resource" | "Log" | "AIOps";
  readonly: true;
  summary: string;
  data: Record<string, unknown>;
};
```

这样旧功能、新功能都可以被 Agent 统一识别、调用、分析，Backstage 前端入口不需要变化。

## 后续交付与变更执行

当前版本已经实现了 Delivery Actions / Change Workflows 的基础代码。只读工具继续负责查询和分析；变更交付通过独立的 `/api/delivery/changes` 系列接口完成，默认是 mock 执行，不会改真实基础设施。

推荐分层：

```mermaid
flowchart TB
  User["用户"] --> Chat["Backstage Chat UI"]
  Chat --> Agent["AIOps Agent"]

  Agent --> Read["Read Tools：查询、诊断、分析"]
  Read --> Plan["生成变更计划 / 交付建议"]
  Plan --> Approval["审批：人工确认 / 工单审批 / 变更窗口"]
  Approval -->|通过| Action["Delivery Actions：执行交付动作"]
  Approval -->|拒绝| Stop["停止，不执行变更"]

  Action --> CICD["CI/CD 或运维系统"]
  Action --> Ticket["工单系统"]
  Action --> Cloud["AWS / Kubernetes / Backstage Actions"]
  Action --> Audit["审计日志"]
```

只读工具和交付动作的边界：

| 类型 | 作用 | 是否可改环境 | 示例 |
| --- | --- | --- | --- |
| Read Tools | 查询事实、诊断问题、生成证据 | 否 | 查资源、查费用、查日志、查告警、查集群状态 |
| Delivery Actions | 执行交付和变更 | 是，但必须审批 | 创建工单、触发流水线、执行回滚、扩容、发布配置 |
| Change Workflows | 串联审批、执行、校验、审计 | 是，但必须受控 | 生成变更计划、等待审批、执行、验证、记录审计 |

交付动作必须具备这些保护：

- 审批：任何写操作都必须先生成计划，再由人或审批系统确认。
- 权限：按用户、团队、环境、服务做 RBAC 控制。
- 审计：记录谁发起、谁审批、执行了什么、结果是什么。
- 幂等：每个交付动作必须有 `changeId` 或 `idempotencyKey`，避免重复执行。
- 分环境：生产环境默认更严格，至少需要审批和变更窗口。
- 可回滚：交付计划要包含验证方式和回滚策略。
- 可解释：Agent 必须展示执行前依据，包括用到的只读工具结果。

已实现的交付接口：

```text
POST /api/agent/chat              # 继续作为用户聊天入口
POST /api/delivery/changes        # 创建变更计划
GET  /api/delivery/changes/:id
POST /api/delivery/changes/:id/approve
POST /api/delivery/changes/:id/execute
POST /api/delivery/changes/:id/verify
POST /api/delivery/changes/:id/escalate
GET  /api/delivery/changes/:id/audit
```

当前交付闭环状态：

```mermaid
flowchart LR
  Planned["planned"] --> Approved["approved"]
  Approved --> Executed["executed"]
  Executed --> Verify["post-change verification"]
  Verify -->|通过| Succeeded["succeeded"]
  Verify -->|失败| Rollback["rollback_required"]
  Rollback --> Escalated["escalated"]
```

闭环行为：

- `execute` 只表示变更动作已执行，不直接代表业务恢复。
- `verify` 会执行变更后复查，当前为 mock verifier，后续可替换成真实告警、日志、集群、SLO 检查。
- 复查通过后状态进入 `succeeded`。
- 复查失败后状态进入 `rollback_required`，表示需要回滚或人工判断。
- `escalate` 用于把失败闭环升级给 SRE、服务 owner 或工单系统。

复查器已经拆成可替换的 checker pipeline：

```mermaid
flowchart LR
  Verify["DeliveryVerifier"] --> Alerts["AlertRecoveryChecker"]
  Verify --> Logs["LogErrorRateChecker"]
  Verify --> Runtime["RuntimeHealthChecker"]
  Verify --> SLO["SloChecker"]
  Alerts --> Result["VerificationResult"]
  Logs --> Result
  Runtime --> Result
  SLO --> Result
```

当前默认配置：

```bash
VERIFICATION_SOURCE=mock
```

生产替换方向：

- `AlertRecoveryChecker`：接 CloudWatch Alarm、Alertmanager 或现有告警平台。
- `LogErrorRateChecker`：接 CloudWatch Logs Insights、OpenSearch、Loki 或现有日志平台。
- `RuntimeHealthChecker`：接 EKS/Kubernetes 只读 API，检查 Deployment、Pod、HPA、Service 状态。
- `SloChecker`：接 Prometheus、Grafana 或 SLO 平台，检查错误率、延迟和 burn rate。

核心原则：

```mermaid
flowchart LR
  Think["大模型负责理解、分析、生成计划"] --> Gate["审批和权限网关"]
  Gate --> Execute["确定性后端动作执行"]
  Execute --> Verify["执行后验证"]
  Verify --> Audit["审计留痕"]
```

也就是说，Agent 可以推动交付，但不能绕过审批直接改生产环境。

创建变更计划示例：

```bash
curl -X POST http://127.0.0.1:8000/api/delivery/changes \
  -H "Content-Type: application/json" \
  -d '{
    "title":"扩容 platform-prod API",
    "summary":"基于告警、EKS pending pods 和日志错误生成的扩容建议",
    "environment":"prod",
    "requestedBy":"alice",
    "actions":[
      {
        "type":"scale_service",
        "target":"platform-prod/api",
        "parameters":{"replicas":6}
      }
    ],
    "evidence":["query_alerts","query_cluster_status","query_logs"],
    "idempotencyKey":"change-platform-prod-api-001",
    "rollbackPlan":"如果错误率未下降，恢复原副本数并升级给服务 owner"
  }'
```

## 只读安全边界

```mermaid
flowchart TD
  Request["工具调用请求"] --> Guard["ReadOnly Guard"]
  Guard -->|query/list/get/describe| Allow["允许执行"]
  Guard -->|create/update/delete/start/stop/scale/apply| Block["拒绝执行"]
  Allow --> Tool["只读工具"]
  Tool --> Data["结构化数据"]
  Block --> Error["403"]
```

安全约束：

- 工具名必须以 `query_`、`list_`、`get_`、`describe_` 等只读前缀开头。
- `create_`、`update_`、`delete_`、`start_`、`stop_`、`scale_`、`apply_` 等变更类前缀会被拒绝。
- MiniMax 只接收后端整理好的只读上下文，不能绕过 `ToolRegistry` 直接操作 AWS。
- 当前 AWS 是模拟账号；后续真实 AWS 也应只接只读 IAM 权限。

## 替换为真实 AWS 查询

后续接真实 AWS 时：

1. 在 `src/integrations/aws/provider.ts` 实现 `AssumeRoleAwsProvider`。
2. 使用 STS AssumeRole 获取短期凭证。
3. IAM 权限保持只读。
4. 将 mock 工具数据替换成 AWS SDK 只读查询：
   - Alert：CloudWatch Alarm 或事件源。
   - FinOps：Cost Explorer。
   - EKS：EKS API 和 Kubernetes 只读 API。
   - Resource：Resource Groups Tagging API、Config 或各服务 Describe API。
   - Log：CloudWatch Logs 只读查询。
   - AIOps：继续在服务端做跨工具关联分析。
5. 保留 `src/tools/guard.ts` 的只读限制。

## 测试

```bash
npm run build
npm test
```

## 运维导航

启动服务后打开 `/navigation`。本地可在 PowerShell 中执行：

```powershell
$env:NAVIGATION_DEMO = "true"
npm.cmd run dev
```

正式部署时，通过现有 AIOps Keycloak 网关代理 `/navigation`、`/navigation/assets/*` 和 `/api/navigation/*`。限制应用端口只对可信网关开放，由网关移除客户端传入的 `x-user-id` 和 `x-user-name` 并在验证登录后注入，以 Keycloak 的 `sub` 作为用户 ID。完成这些设置后开启 `NAVIGATION_TRUST_KEYCLOAK_PROXY=true`。

书签和个人设置默认保存在工作目录的 `.navigation-data.json`。单实例部署可用 `NAVIGATION_DATA_FILE` 指定持久卷上的文件路径，并确保父目录已存在且限制访问。多实例部署需要共享数据库支持。

从 Chrome、Edge、Firefox 导出的书签 HTML 可在页面导入。导出包含自己添加的书签及项目、环境、服务类型和标签。重新导入时默认设为私有。收藏当前网页可将「收藏到 AIOps」拖到浏览器书签栏，在目标网页点击后填写分类并保存。浏览器限制书签脚本的页面仍可在 AIOps 中手动添加地址。

## 基于证据的 RCA 与 Agent 运行中心

聊天和告警 RCA 共用 AgentOrchestrator、LangGraph 与 ToolRegistry。RCA 由已采集的数据生成结构化报告，检查账号、集群、采集时间和调度事件，输出观测事实、证据引用、根因假设、缺失证据和验证步骤。假设不自动触发扩容变更。

从运维导航进入「Agent 运行中心 / 证据 RCA」，页面地址为 /operations。可运行 capacity、oom、crashloop、release_change、healthy、missing、tool_failure 七种假数据场景，聊天与告警入口使用相同的 Agent，不依赖 HolmesGPT。

RCA 覆盖 Pending CPU 调度证据、明确的 OOMKilled 终止原因、CrashLoopBackOff 同 Pod/容器错误日志，以及最近发布关联。退出码 137 不会单独判为 OOM。发布关联要求同账号、集群、命名空间、工作负载、目标镜像，且发布发生在故障前 30 分钟内；日志关联限定同容器及故障后 10 分钟内。证据须有近期采集时间。报告展示证据编号、配置差异、假设限制和验证步骤，时间关联不会直接认定发布为根因，也不会自动回滚。

演示数据在 `src/operations/service.ts` 中生成。生产接入时需要用实际容器状态、上一实例日志、发布审计与指标替换这些数据；当前规则不声称覆盖所有故障根因。

### 告警中心与 RCA 连续追问

通过导航栏「告警中心」进入 `/alert-center`。页面自动初始化四类模拟告警（OOM、CrashLoopBackOff、最近发布关联、证据不足），支持搜索和账号/RCA 状态筛选。初始化幂等，刷新不会重复生成样例。详情展示同一份共享 Agent RCA 报告、证据编号、原始采集时间，以及按时间排序的部署、首次故障、错误日志和报告生成记录；没有发布证据会明确提示。

点击「进入 Agent Chat 继续追问」，通过告警 ID 加载后端授权上下文，不在 URL 中传递报告或云凭据。聊天可展开完整证据与发布时间线，并继续提问。追问和回答保存在同一任务记录中，页面刷新或服务重启后可恢复。追问按原调查时点评估证据，明确标注历史快照，不将旧采样冒充实时数据；该调查入口始终只读，询问回滚也不会执行变更。

```mermaid
sequenceDiagram
  participant U as 用户
  participant A as 告警中心
  participant S as 用户隔离任务存储
  participant C as Agent Chat
  participant G as 共享 LangGraph Agent
  U->>A: 查看模拟告警
  A->>S: 获取报告、证据与发布时间线
  U->>C: 携带告警 ID 继续追问
  C->>S: 校验所有者和模块权限，加载历史
  C->>G: 问题 + 历史 + 原调查证据快照
  G->>S: 保存调查回答
  C-->>U: 展示回答与证据
```

| 接口 | 用途 |
| --- | --- |
| `GET /api/alert-center/` | 当前用户的告警与报告 |
| `POST /api/alert-center/demo` | 幂等初始化模拟告警 |
| `GET /api/alert-center/:id` | 授权后的详情、时间线与追问历史 |
| `POST /api/alert-center/:id/chat` | 共享 Agent 的只读追问，body 为 `{ "message": "这次发布改了什么？" }` |

这些接口检查 Alert、AIOps、EKS、Log 权限，并按用户隔离记录。可信 Keycloak 网关模式要求身份及权限头；本地演示仍使用已有模拟身份机制。演示不连接真实 AWS、本地模型、邮件或外部通知服务。生产仍需持久数据库、真实身份网关与实际数据源。

### RCA 报告收件规则与模拟发送

在告警中心点击「RCA 报告发送配置」，可新增、编辑、停用或删除当前用户的收件规则。每条规则包含账号、告警级别、邮箱列表和启用状态；账号/级别均支持「全部」。两项条件同时匹配，多条启用规则命中时合并邮箱、转小写并去重。可点击「添加示例规则（假邮箱）」快速体验。告警 RCA 完成后会按规则自动模拟发送，仍不会投递真实邮件。

在告警详情点击「预览 / 模拟发送 RCA 报告」，先查看实际匹配收件人、报告正文、证据、发布时间线和验证建议，再进行模拟发送。下方记录展示时间、账号、级别、收件人、结果和当次报告快照。报告为证据不足时也可发送，但会保留该状态；无报告或无收件人时记录为「已跳过」。模拟成功仅表示写入本地记录，没有邮件投递。

规则和发送记录分别按用户隔离，服务重启后可恢复。存储路径由 `RCA_NOTIFICATION_DATA_FILE` 指定，未设置时使用 `OPERATIONS_DATA_FILE` 的路径加 `.notifications`。这是单进程演示存储。发送支持请求标识去重，预览后规则或报告变化会返回 409，需重新预览；后续修改规则不会改变已有发送记录。

| 接口 | 用途 |
| --- | --- |
| `GET/POST /api/alert-center/notification-rules` | 获取 / 新建规则 |
| `PUT/DELETE /api/alert-center/notification-rules/:ruleId` | 编辑 / 删除本人规则 |
| `GET /api/alert-center/:id/notification-preview` | 匹配收件人，生成报告与预览指纹 |
| `POST /api/alert-center/:id/notifications` | 模拟发送，body 为 `{ "key": "唯一请求标识", "previewHash": "预览返回的指纹" }` |
| `GET /api/alert-center/notification-records` | 本人的模拟发送记录及不可变报告快照 |

当前通知模块只有本地模拟记录器，不包含 SMTP 或外部 HTTP 发送实现。生产接入时再替换投递器及数据库，并补齐组织级规则管理和真实邮件状态回执。

自动通知在告警调查完成、报告和结束时间已保存之后触发。列表与详情展示「已自动模拟发送 / 自动发送已跳过 / 自动发送失败」及原因，记录区区分自动与手动。RCA 证据不足也是一份完成的报告，可以保留证据不足说明后发送；调查失败或没有报告不会自动发送。通知失败不会将成功的 RCA 改为失败。

每个调查任务使用持久化的 `auto:<调查ID>` 去重标识；刷新、重复初始化、重复完成回调及重启恢复不会重复生成自动记录。恢复时，若同一报告已手动模拟发送给相同收件人，也会复用该记录。自动标识不允许由手动接口提交。已跳过的报告不会因后来修改规则而自动重发；配置好规则后，可在详情点击「重新调查并自动模拟发送」，创建新调查并查看新的报告、自动状态和记录。手动补发也会检查相同报告和收件人的成功记录，已有成功投递时记录去重跳过。

启动时会恢复已完成但尚未处理通知的告警报告，并重试标记为通知失败的任务；已发送/已跳过的任务不重新处理。若崩溃发生在通知记录落盘与任务状态保存之间，恢复会复用已持久化的记录。该去重保证适用于当前单进程、本地模拟投递器；真实邮件和多实例部署应使用数据库唯一键、事务 outbox 及投递端幂等机制。

新增 `POST /api/alert-center/:id/reinvestigate`：校验告警所有者及模块权限后，用假数据重新运行共享 Agent，自动处理新报告的通知并返回新告警调查详情。普通聊天及告警追问不会触发报告重发。

### 模拟失败、重试与手动补发

在「RCA 报告发送配置」中设置模拟投递器：正常成功、下一次失败后恢复、持续失败。设置仅影响当前用户，并持久保存；只有实际尝试模拟投递时才消耗「下一次失败」，跳过和去重不消耗。可配置规则后设为下一次失败，再点击「重新调查并自动模拟发送」，查看失败状态和失败记录。

发送记录支持「重试此失败记录」及「预览后手动补发」。每次新尝试都保存状态、时间、收件人、正文快照、尝试序号和重试来源记录 ID，原失败记录不覆盖。重试沿用原预览指纹；账号/级别规则或报告变化时返回 409，必须重新预览补发，避免无提示改变收件人。模拟失败不影响 RCA 调查成功状态。

同一请求标识重放只返回原记录，不新增尝试；不同标识再次请求已成功的同一报告及相同收件人，会保存一条「去重跳过」记录并关联成功记录，不再次投递。重放旧失败响应不会把告警状态从成功改回失败。投递失败按下述自动重试策略处理，或由用户显式重试；刷新页面本身不产生尝试。存储失败且没有写入尝试记录时仍可按原自动标识恢复。

| 接口 | 用途 |
| --- | --- |
| `GET/PUT /api/alert-center/notification-simulation` | 获取/设置模拟投递模式，body 为 `{ "mode": "success 或 fail_once 或 always_fail" }` |
| `POST /api/alert-center/:id/notification-records/:recordId/retry` | 重试本人告警的失败记录，body 为 `{ "key": "本次尝试的唯一标识" }` |

手动补发复用现有报告预览与通知接口。所有记录仍是本地模拟结果，没有 SMTP、外部通知或真实邮件发送。测试存储使用独立临时目录，避免并行测试或本地演示相互覆盖。

### 可配置的后台自动重试

在发送配置中设置「启用自动重试」「重试间隔（秒）」和「最大自动重试次数」。默认启用，间隔 30 秒，最多自动重试 3 次；次数不包含首次发送。演示支持间隔 1–3600 秒、上限 0–10 次（0 表示失败后立即转人工）。配置按用户保存，修改后应用于仍在等待的任务；暂停不会删除历史记录。

服务启动后台调度器，每 500ms 检查到期任务。下次时间由最近失败时间加配置间隔计算；重启后恢复剩余次数及到期时间。告警列表和详情显示已用/最大次数、下次时间、成功或暂停状态。等待重试时页面每 2 秒更新进度及尝试记录，隐藏页面或打开配置弹窗时暂停页面轮询，后台调度继续运行。

每次自动重试使用持久化的 `auto-retry:<调查ID>:<序号>` 标识，保留原失败来源、正文及预览校验。到上限后显示「需要人工处理」，不再自动尝试；规则或报告发生变化时停止自动重试，记录原因并提示人工重新预览。手动补发仍可使用，成功后后台停止重试，不会把已有成功状态回退。重复调度、刷新、重启及通知记录与任务状态保存之间的恢复都不会重复模拟投递。

新增 `GET/PUT /api/alert-center/notification-retry-policy`，body 为 `{ "enabled": true, "intervalSeconds": 30, "maxRetries": 3 }`。告警详情中的 `retryProgress` 返回状态、已用次数、上限和下次时间；发送记录的 `auto_retry` 表示后台自动重试。人工重试与补发不重置该调查的自动次数预算。

演示建议：设为「持续模拟失败」、间隔 1 秒、最大 2 次，重新调查一条有收件规则的告警，观察首次失败和两次自动重试后转人工；然后恢复模拟成功，通过手动补发完成处置。调度为单进程本地模拟实现，多实例和真实邮件投递仍需数据库事务、任务租约及投递端幂等支持。

### 完整闭环与人工处理

告警中心支持按账号、严重级别、告警状态、RCA 状态及通知结果筛选；空筛选结果会同时清空详情。发送记录可筛选当前调查或全部调查及发送结果，界面展示最近 50 条匹配记录，全部记录仍保存在后端。

新增人工接手、人工标记恢复和重新打开入口，保存操作者身份、原因及时间。人工标记恢复只修改本地管理状态，会停止待执行的自动重试，不表示 AWS 已执行修复。相同状态重复提交不增加审计事件；恢复后的告警须重新打开才能再次调查。

重新调查会生成同一告警的新报告版本，不重复统计为活跃告警；旧版本通过「调查历史」查看，保留原证据及追问入口。旧报告的失败自动重试在新报告出现后停止。重新调查接口支持请求标识去重，防止重复点击或网络重放创建多次调查。

完整演示步骤、架构流程及验收边界见 [告警与 RCA 通知闭环演示手册](docs/alert-notification-runbook.md)。

### 统一主界面导航

浏览器打开服务根路径 `/`，显示原运维导航首页；`/navigation` 仍可直接访问。Agent Chat、告警中心和运行中心均通过该导航的原菜单进入，模块页面复用首页侧栏的品牌、分组、名称和顺序，仅右侧切换模块内容并高亮当前菜单。告警进入聊天追问、查看任务轨迹时同样保留平台导航，查询参数与会话上下文继续传递。Agent Chat 内部的个人项目和历史对话栏继续保留。

统一外框使用同源内容页面承载现有演示模块，模块内部原来的简化平台侧栏隐藏；未实现的菜单保留原占位状态。`/health` 提供 JSON 健康信息，根路径的非 HTML 请求仍保留原 JSON 响应契约。

### 新增模块交互演示

原导航的集群状态、AWS Health、成本概览、成本浏览器、RI/SP 情况、单位成本、SSL 证书管理和 WAF 管理器均已接入可交互假数据页面。支持查询筛选、资源详情、集群共享 RCA、Health 处理记录、成本对比及分组；证书和 WAF 变更通过人工确认、批准和模拟执行更新本地数据，保留审计、请求去重和资源版本检查。

状态按用户隔离并持久化，默认文件为 `.platform-modules.json`，配置项为 `PLATFORM_MODULES_DATA_FILE`。这些页面不连接真实 AWS，也不包含真实证书或云凭据。详细菜单、API、权限边界及逐步验收说明见 [平台模块演示手册](docs/platform-modules-demo.md)。

任务轨迹记录工具开始、完成、失败、采集结果和实际耗时。任务与反馈保存在 .operations-runs.json，可通过 OPERATIONS_DATA_FILE 指定路径。此存储适用于单进程演示，重启时未完成任务标为 interrupted。使用可信身份网关时，运行中心要求 AIOps 权限，各用户只能查看和评价自己的任务。

运行指标包括执行成功率、平均和 P95 耗时、工具失败、证据不足和有帮助反馈。执行成功表示调查完成，不代表根因已确认。Token 与成本尚未采集，返回 null。

接口包括 GET /api/operations/runs、GET /api/operations/runs/:id、POST /api/operations/runs、GET /api/operations/metrics 和 PUT /api/operations/runs/:id/feedback。

### 多账号只读工具网关

接入现有 Keycloak 网关时，开启 `AIOPS_TRUST_KEYCLOAK_PROXY=true`。限制 API 只允许可信代理访问，由代理移除并重新注入 `x-user-id`、`x-user-name`、`x-user-groups`、`x-user-roles` 和 `x-module-permissions`。用户 ID 使用 Keycloak subject。真实 AWS 查询还要求账号与集群对应的用户组授权。

将 `AIOPS_AWS_MODE` 设为 `assume-role`，为服务进程配置 AWS CLI v2 和 Jump 账号凭据来源。以下为目标白名单配置示例，账号、角色及用户组需替换为实际值。

```powershell
$env:AIOPS_TRUST_KEYCLOAK_PROXY = 'true'
$env:AIOPS_AWS_MODE = 'assume-role'
$env:AWS_PROFILE = 'aiops-jump'
$env:AIOPS_AWS_TARGETS = '[{"account":"wallpaper-stg","cluster":"wallpaper-stg","region":"ap-southeast-1","roleArn":"arn:aws:iam::123456789012:role/AIOpsReadOnly","logGroup":"/aws/eks/wallpaper-stg/application","groups":["/aiops/wallpaper-stg"]}]'
```

Backstage 的 Agent Chat 通过现有可信网关提交 `POST /api/agent/chat`，请求体示例为 `{"message":"排查 Pod 重启","target":{"account":"wallpaper-stg","cluster":"wallpaper-stg"}}`。目标从服务端配置解析，浏览器不能指定角色或日志组。日常查询和共享 Agent RCA 共用这个工具注册表。真实模式目前有 EKS 集群元数据和 CloudWatch 日志计数，过滤日志限最近 30 分钟和单页最多 40 条。应用在每个请求内复用临时凭据。目标角色仅需获准读取指定 EKS 集群和日志组。当前会话由应用进程内保存。

AWS MCP 和 DeepWiki 可以在 ToolRegistry 增加适配器。对 AWS MCP 映射具体的只读业务工具，由网关解析账号和授权。DeepWiki 使用显式允许的仓库，可用于查阅代码上下文。将实时证据与仓库文档分别标注来源。

#### AWS MCP 与 DeepWiki

AWS 查询默认经固定的 AWS CLI 命令执行。要切换到 MCP，在对应的 `AIOPS_AWS_TARGETS` 记录中加上 `"mcpUrl":"http://127.0.0.1:5051/mcp"`。每个桥接进程仅绑定一个账号、集群和日志组。为桥接进程配置 Jump 账号凭据，把同一目标记录（去掉 `mcpUrl`）作为 `AIOPS_AWS_MCP_BINDING`，再运行 `npm.cmd run build` 和 `npm.cmd run start:aws-mcp`。多个目标分别配置端口。这个桥接服务使用 Streamable HTTP，只接受本机请求，公开的工具仅为 `eks_describe_cluster` 和 `cloudwatch_sample_logs`。

如需仓库文档，在目标记录中添加 `"deepWikiRepo":"owner/public-repo"`。拥有 ServiceCatalog 权限的用户可通过统一工具网关查询。DeepWiki 只接收配置中的公开仓库名和固定文档问题。用户原文、AWS 日志和凭据不会发往 DeepWiki。

## Agent Chat 模块联动

导航保持不变。Agent Chat 已接入集群、AWS Health、费用、SSL 证书和 WAF 的共享模拟数据，支持跨账号查询、证据表格、多轮补充账号，以及证书/WAF 的待审批变更。批准与模拟执行分别需要人工确认，状态及审计记录与模块页同步。

完整交互示例、工具路径和生产替换边界见 [Agent Chat 模块联动演示](docs/agent-module-chat.md)。

聊天现支持 SSE：实时展示账号识别、权限校验、逐账号工具查询与联动汇总过程；结论增量显示，可停止生成并保留部分证据。假数据明确标注模拟分段输出，本地 OpenAI 兼容模型适配器支持原生流式响应。断流和错误会标记未完成，变更仍须人工审批与单独确认执行。

多轮追问支持沿用账号、集群/工作负载/Pod、命名空间、费用服务和时间范围，例如“继续查日志”“对比上月”。信息不足时先澄清，界面展示当前上下文并提供快捷答复；改查其他模块或取消不会误触发之前的变更。

个人项目、历史、消息和追问上下文已保存到 PostgreSQL，刷新页面或重启服务后可以继续对话。通过 `DATABASE_URL`、`AGENT_DATABASE_SCHEMA` 配置连接；所有用户数据都按 owner 隔离，数据库同时启用 RLS。个人栏可切换 Alice / Bob 演示隔离，原导航保持不变。

历史列表支持服务端游标分页（默认 20 个会话）、标题和历史提问搜索、按项目或未分组筛选，不返回消息正文。打开会话才读取最近 20 轮，点击「加载更早消息」按页补读，继续追问沿用最新上下文。执行 `npm run seed:history -- demo-alice` 可添加 55 个假会话和一个 80 轮长会话，用于验证分页、搜索、刷新恢复和用户隔离。详细参数见 [历史分页说明](docs/agent-module-chat.md#历史分页搜索和项目筛选)。

本机已安装 PostgreSQL 时，可执行 `npm run db:local` 启动独立的本地演示实例，然后 `npm run build`、`npm run start:postgres`。如需迁移旧文件，先停止旧版服务，再执行 `npm run migrate:workspace -- .agent-workspace.json`；原文件保留，重复导入幂等，冲突则整批回滚。测试使用真实 PostgreSQL：先运行本地实例，或设置非超级用户的专用 `TEST_DATABASE_URL` 后执行 `npm test`。详细边界见 [PostgreSQL 持久化说明](docs/agent-module-chat.md#postgresql-运行与迁移)。
