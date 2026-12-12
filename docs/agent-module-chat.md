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
| 查询 prd WAF 黑名单 | 只读，不创建变更 |
| stg WAF 封禁 198.51.100.42 | 创建待审批计划，批准后仍需单独确认执行 |
| stg 续期证书 / stg 验证证书 / stg 部署证书 | 分阶段生成计划，每阶段独立审批、执行 |
| 两个账号续期证书 | 先追问单个目标账号，不批量修改 |

## 接口与边界

`POST /api/agent/chat` 使用 `channel: "platform"`，携带 `message`、`conversation_id`、`request_id`；可传 `accounts` 作为前端选择范围。现有普通聊天及 RCA 契约保持兼容。默认响应为 JSON；前端发送 `Accept: text/event-stream` 开启 SSE。响应包括 answer、accounts、tool_calls、trace、可选 change 或 needs_clarification。

SSE 按实际执行顺序返回 `account → authorization → plan_start → plan → tool_start/tool_result → correlation → answer_start → delta → done`。工具事件按账号分别记录，可并行交错；最终 `done.result` 是完整权威结果，澄清或变更说明可能替换/补充先前的初步总结。每条过程事件带递增序号与时间，界面展示账号来源、工具状态、查询记录数、联动阶段和可折叠的执行轨迹；个人历史保存这些轨迹，但它们不是模型的隐藏思考过程。

假数据使用 `mock-chunks` 明确标注模拟分段输出；本地 OpenAI 兼容适配器使用 `stream: true` 转发原生 `delta.content`（`model-stream`）。没有流式方法的自定义适配器标注 `buffered`，不伪装成原生 Token 流。停止按钮中止请求并通知后端取消；保留部分证据及文字并标记未完成。断流、模型流缺少 `[DONE]`、权限拒绝、超时均不会显示分析成功。流发送心跳、防代理缓冲，处理背压，最长运行 120 秒。同请求重放不重新查工具或创建变更；重放轨迹明确标记缓存结果。

只读结果来自 `/api/modules` 相同的本地模拟快照。`query_cluster_status`、`query_aws_health`、`query_service_cost`、`query_certificates`、`query_waf` 均经过模块权限检查。费用还支持上月、EC2、RI/SP、单位成本。模拟模型采用明确标注的规则演示；配置本地 OpenAI 兼容模型后，规划器从有权限的完整工具目录选择工具并基于返回证据总结，不依赖演示关键词。模型错误不会伪装为已完成分析。

变更与模块页共用 `/api/modules/changes` 工作流，必须具有模块权限及 Delivery 权限。聊天仅生成计划，不能直接执行。审批、拒绝及执行须显式人工确认；执行检查资源版本、生命周期及幂等性。请求编号绑定同一问题，变更幂等键稳定；不同问题不能复用同一请求编号。其他尚无执行器的变更（删除集群、扩容等）会明确拒绝执行。

所有云数据和变更均为假数据，不连接真实 AWS。当前会话上下文和请求回放为进程内有界缓存（500 会话、每会话 100 请求），服务重启后缺失上下文需要重新明确账号；前端项目与历史沿用本机存储。生产应替换为身份绑定的持久会话、账号级授权、独立审批人和真实 AWS provider；网关身份头仅可由受信的 Keycloak 代理注入。本次测试证明演示流程与权限检查，不代表本地模型真实意图识别准确率或生产 RCA 准确率。
