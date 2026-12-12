# Agent Chat 与模块联动演示

从原导航进入 **Agent Chat**，使用自然语言查询模块。新增路径复用模块页的 `ModuleStore`、只读 `ToolRegistry` 和模型适配器，使用 LangGraph 的 plan → tools → summarize 流程；告警调查入口继续使用既有共享 RCA，不引入 HolmesGPT。

```mermaid
flowchart TD
  A[原导航 Agent Chat] --> B[统一 /api/agent/chat · platform channel]
  B --> C[会话账号与模块权限检查]
  C --> D[LangGraph 工具规划]
  D --> E[ToolRegistry 只读工具]
  E --> F[与模块页共享的模拟数据]
  F --> G[模型汇总与逐账号证据]
  G --> H[查询结果 / 缺信息追问]
  G --> I[证书或 WAF 待审批计划]
  I --> J[人工勾选批准 / 拒绝]
  J --> K[再次勾选确认模拟执行]
  K --> L[状态更新、幂等检查和审计]
```

## 可直接演示的问题

| 输入 | 行为 |
| --- | --- |
| 两个账号全面检查集群、AWS Health、费用、证书和 WAF | 并行查五类工具，逐账号展示表格及 JSON 证据 |
| 对比两个账号本月费用 | PRD 3427.20、STG 786.70，合计 4213.90 USD |
| 上月呢 | 在当前会话沿用账号和费用模块，查询上月 |
| prd 查询 render-worker 命名空间 render 的状态 → 继续查日志 | 沿用账号、工作负载和命名空间，调用独立 `query_logs` |
| prd EC2 本月费用 → 对比上月 → 本月呢 | 保留 EC2 筛选，展示本月、上月、差额与变化率；可再切回本月 |
| 两个账号费用 → 对比上月 | 每个账号分别比较，不混合不同账号数据 |
| 继续查日志（新会话）→ 生产 → render-worker | 逐轮补充账号和资源，信息足够后再查日志 |
| 查询 prd WAF 黑名单 | 只读，不创建变更 |
| stg WAF 封禁 198.51.100.42 | 创建待审批计划，批准后仍需单独确认执行 |
| stg 续期证书 / stg 验证证书 / stg 部署证书 | 分阶段生成计划，每阶段独立审批、执行 |
| 两个账号续期证书 | 先追问单个目标账号，不批量修改 |

## 接口与边界

`POST /api/agent/chat` 使用 `channel: "platform"`，携带 `message`、`conversation_id`、`request_id`；可传 `accounts` 作为前端选择范围。现有普通聊天及 RCA 契约保持兼容。默认响应为 JSON；前端发送 `Accept: text/event-stream` 开启 SSE。响应包括 answer、accounts、tool_calls、trace、可选 change 或 needs_clarification。

SSE 按实际执行顺序返回 `account → authorization → plan_start → plan → tool_start/tool_result → correlation → answer_start → delta → done`。工具事件按账号分别记录，可并行交错；最终 `done.result` 是完整权威结果，澄清或变更说明可能替换/补充先前的初步总结。每条过程事件带递增序号与时间，界面展示账号来源、工具状态、查询记录数、联动阶段和可折叠的执行轨迹；个人历史保存这些轨迹，但它们不是模型的隐藏思考过程。

假数据使用 `mock-chunks` 明确标注模拟分段输出；本地 OpenAI 兼容适配器使用 `stream: true` 转发原生 `delta.content`（`model-stream`）。没有流式方法的自定义适配器标注 `buffered`，不伪装成原生 Token 流。停止按钮中止请求并通知后端取消；保留部分证据及文字并标记未完成。断流、模型流缺少 `[DONE]`、权限拒绝、超时均不会显示分析成功。流发送心跳、防代理缓冲，处理背压，最长运行 120 秒。同请求重放不重新查工具或创建变更；重放轨迹明确标记缓存结果。

只读结果来自 `/api/modules` 相同的本地模拟快照。`query_cluster_status`、`query_aws_health`、`query_service_cost`、`query_certificates`、`query_waf` 均经过模块权限检查。费用还支持上月、EC2、RI/SP、单位成本。模拟模型采用明确标注的规则演示；配置本地 OpenAI 兼容模型后，规划器从有权限的完整工具目录选择工具并基于返回证据总结，不依赖演示关键词。模型错误不会伪装为已完成分析。

### 多轮追问与澄清

会话保存结构化 `context`：账号集合、模块、集群、工作负载、Pod、命名空间、费用服务筛选、账期、是否对比上月、日志分钟范围。每轮返回该上下文，SSE 增加 `context` 事件，前端直接展示沿用范围。普通追问只继承查询条件，绝不继承写操作作为新的执行指令。

`query_logs` 使用与集群页相同的 Pod 清单生成明确标注的模拟日志，按资源和最近 1 分钟至 24 小时筛选；访问需要 EKS 和 Log 权限，每轮重新校验。新会话缺少账号或日志资源时反问，并提供快捷答复。资源不存在时不会静默查其他资源，切换账号会清除旧集群与 Pod 绑定，再按保留的工作负载重新定位。取消或改查其他模块会丢弃待补充变更意图。

“对比上月”在费用上下文中计算本月、上月、差额、变化率；保留账号与 EC2 等服务筛选。“上月呢”只切换账期。如果当前是日志上下文，会先确认是否改查费用，不能凭最近日志伪造上月分析。没有日志匹配也不等于没有故障。演示语义解析仍有规则边界，不能据测试数宣称任意自然语言的识别准确率。

变更与模块页共用 `/api/modules/changes` 工作流，必须具有模块权限及 Delivery 权限。聊天仅生成计划，不能直接执行。审批、拒绝及执行须显式人工确认；执行检查资源版本、生命周期及幂等性。请求编号绑定同一问题，变更幂等键稳定；不同问题不能复用同一请求编号。其他尚无执行器的变更（删除集群、扩容等）会明确拒绝执行。

所有云数据和变更均为假数据，不连接真实 AWS。本次测试证明演示流程与权限检查，不代表本地模型真实意图识别准确率或生产 RCA 准确率。

## 持久化个人工作空间

当前前端使用后端 `WorkspaceStore` 保存项目、个人对话、消息、工具证据、执行轨迹、待澄清问题、结构化上下文、请求回放与最近选中的对话。默认路径为 `.agent-workspace.json`，可用 `AGENT_WORKSPACE_DATA_FILE` 配置；数据文件已加入 gitignore。保存通过临时文件加原子重命名完成；写入失败回滚内存，损坏文件不会被空白工作空间覆盖。

```mermaid
flowchart LR
  UI[Agent Chat 个人历史 / 项目] --> ID[受信网关用户身份 / 本地演示身份]
  ID --> API[用户隔离的 workspace API]
  API --> Store[WorkspaceStore 原子持久化]
  Chat[统一聊天入口] --> Store
  Store --> Context[恢复账号 / 资源 / 时间 / 澄清状态]
  Context --> Chat
```

| 接口 | 用途 |
| --- | --- |
| GET `/api/agent/workspace` | 当前用户的项目、会话、消息及选择状态 |
| POST `/api/agent/workspace/projects` | 创建项目 |
| PATCH / DELETE `/api/agent/workspace/projects/:id` | 重命名 / 移除分组，对话保留 |
| POST `/api/agent/workspace/conversations` | 新建本人会话，可关联本人项目 |
| GET / PATCH / DELETE `/api/agent/workspace/conversations/:id` | 读取、改名、移动分组或删除本人会话 |
| POST `/api/agent/workspace/selection` | 保存当前选中的会话 |

浏览器不再将完整工作空间写入 localStorage，也不自动导入此前无法确定归属的共享浏览器历史；旧浏览器数据保留原样。新版本产生的对话从后端恢复，刷新或重启后可以继续追问。原始 legacy `/api/agent/conversations` 接口保留兼容，当前界面使用上表中的持久化接口。

每次读写均从服务端身份取得 owner，不接受客户端提供 owner 或伪造助手消息；跨用户读取、移动、改名、删除均返回 404。每轮工具权限仍重新检查，历史中已无权限的分析证据会隐藏，审批卡片读取模块存储中的最新变更状态。已完成请求可在重启后幂等回放，不重复追加消息或创建变更；中断的请求编号不可改成另一个问题继续使用。

流式过程周期性保存部分文字、证据和轨迹。重启时将遗留 running 记录标为 interrupted，已保存部分结果可见，不会自动执行或假装分析完成；继续追问沿用最后一次已完成的上下文。每会话演示上限为 1000 轮，达到上限应新建会话，不会静默删除旧历史。

开启 `NAVIGATION_DEMO=true` 且非 production、非受信网关模式时，个人栏提供 local-user / demo-alice / demo-bob 模拟切换。演示 Cookie 为 HttpOnly、SameSite=Strict，仅用于本地验证隔离，不能作为生产认证。真实 Keycloak 接入沿用 `AIOPS_TRUST_KEYCLOAK_PROXY=true`；网关须校验登录并覆盖身份头，阻止用户绕过网关直连。

当前文件存储面向单进程本地演示，服务重启需保留原文件或持久卷。生产多实例应换成数据库事务、分页查询、备份及保留策略；账号级授权、独立审批人和真实 AWS provider 仍由宿主平台接入。
