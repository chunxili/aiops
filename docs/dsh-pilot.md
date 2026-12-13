# DSH 主 Agent 与内部模型试点

本试点使用官方 `@deepseek-ai/dsh@0.2.2-rc.5`，不是仿写运行时。主 Agent 和集群诊断子 Agent 均调用配置的内部 OpenAI Chat Completions 接口。AWS 数据仍由原模块假数据提供；导航、用户身份入口、模块权限、PostgreSQL 会话与变更审批流程保留。

```mermaid
flowchart TD
  UI[原 Agent Chat / 导航] --> API[原 API：身份、会话、账号上下文]
  API --> DSH[DSH 主 Agent：内部模型选择下一步]
  DSH --> Direct[直接只读查询 / 澄清]
  DSH --> Child[集群诊断 Agent]
  Child --> Skills[原生 Skills：集群清单 / 集群诊断]
  Direct --> Registry[原 ToolRegistry：授权与只读校验]
  Skills --> Registry
  Registry --> Data[原模块 AWS 假数据]
  Data --> DSH
  DSH --> Stream[主 Agent 模型增量输出 / SSE]
  Stream --> UI
  API --> Approval[原变更计划、人工审批与模拟执行]
```

## 安装与启动

主服务继续使用 Node 20；DSH 的隔离依赖锁定 Node 24.13.0。模型不会继承 AWS 凭证，也没有 shell、文件编辑或任意网络工具。

```powershell
npm ci
npm run dsh:install
npm run build
npm run db:local
```

数据库配置沿用 `.env.postgres.local`，不要提交凭证。在本地创建被 Git 忽略的 `.env.dsh.local`：

```dotenv
DSH_MODEL_BASE_URL=http://127.0.0.1:8001/v1
DSH_MODEL_NAME=your-internal-tool-calling-model
DSH_MODEL_API_KEY=
DSH_MODEL_TIMEOUT_MS=30000
DSH_PILOT_TIMEOUT_MS=45000
INTERNAL_MODEL_ALLOWED_HOSTS=localhost,127.0.0.1,::1
PORT=8183
HOST=127.0.0.1
```

将地址、模型名及可选 API Key 替换成实际内部服务配置。使用内部 DNS 时须加入主机白名单。私有 IPv4 可直接配置，HTTP 重定向被拒绝；主机白名单不等于 DNS/网络层隔离，部署时仍需限制出口。

```powershell
npm run start:dsh
```

从原导航进入 Agent Chat；`/agent-chat/demo/` 是原工作台入口，不新增菜单。主 Agent 读取当前工具描述和 Skills 目录，由模型决定直接调用还是使用 `cluster_diagnose` 委派。普通状态查询不必创建子 Agent；诊断子 Agent 通过 DSH 原生 `spawn` 执行并加载 `cluster-diagnosis`，最多一层。

兼容 `LOCAL_MODEL_BASE_URL` / `LOCAL_MODEL_NAME` / `LOCAL_MODEL_API_KEY`。支持根地址、`/v1` 和完整 `/v1/chat/completions` 地址。必须支持 `tools` / `tool_calls`；只支持普通文本聊天的模型不能完成此试点。

## 交互与安全边界

- 原前端 `channel: platform` 的聊天链路保留 PostgreSQL 用户隔离、请求幂等、历史、上下文与 SSE。专业 Agent 的创建、Skill 加载、工具调用进入现有过程展示；最终文本来自模型实时增量，不是预置结论或打字机效果。
- 模型只能选择服务端授予的工具。每次调用通过原 ToolRegistry；账号和资源由后端已解析的上下文绑定，不接受模型扩大范围。集群子 Agent 只有集群和已授权日志工具。无 Log 权限不会向模型提供日志工具。
- 原账号解析仍是现有上下文解析器；当前新增的是模型选择工具、专业 Agent 与 Skills。没有把所有实体解析都改成模型。需要补充目标时继续走原澄清流程。
- 现有受支持的证书/WAF 变更继续产生待审批计划，不交给 DSH 直接执行。其他变更没有执行器。DSH 本身不暴露写工具；新增加写能力须另接原审批执行器，不能只改工具描述。
- 模型地址缺失、未知工具、参数错误、工具失败、HTTP 错误、流截断、超时或取消都报调查未完成，不回退固定模型响应。日志与接口错误不输出模型 Key、服务端原始错误体或思考内容。
- 单次预算：最多 12 次模型请求、6 次原注册工具调用、1 个子 Agent。试点禁止 production 或真实 AssumeRole 模式。此限制是试点隔离边界，尚不是生产 DSH 部署方案。
- 旧版无 `channel` 的 API 使用兼容运行层，其会话仍是原内存存储；前端工作台使用原 PostgreSQL 链路。告警与其他非试点后台流程保持原行为，未声称全部迁移到 DSH。

## 验证方式与局限

测试启动真实 DSH 子进程，并连接测试专用的 OpenAI 兼容 HTTP 服务，检查流协议、工具选择、原生委派、Skills、权限、双账号快照、会话回放、审批与失败路径。测试服务只位于 `src/tests/fixtures`，生产插件没有脚本规划器。

这能验证接口和运行流程，不能替代内部实际模型的语义准确率评测。本次没有提供可访问的内部模型地址，因此未进行该服务的联调；配置后应再用真实模型验证中文表达、多轮省略、工具参数、并发和模型上下文窗口。

```powershell
npm run build
npm test
```
