# 智能商城 MCP 助手（mcp-shopping-assistant-agent）

基于 **MCP（Model Context Protocol）+ DeepSeek** 的智能商城示例：服务端用 **Streamable HTTP** 单端点 `/mcp` 暴露商品、库存、订单与购买四个工具；客户端用 DeepSeek 完成"自然语言 → 工具调用 → 数据落库 → 最终回答"的闭环；仓库同时提供分层测试体系、覆盖率门禁与 CI 流水线。

当前状态：全量 **278** 条用例通过，覆盖率实测 **行/语句 93.28%、分支约 86.4%、函数 93.25%**（门槛：行/语句 ≥ 90%、分支/函数 ≥ 85%）。

## 1. 技术栈

| 层次 | 选型 | 版本 |
| --- | --- | --- |
| 运行时 | Node.js | `>= 20`（最近一次测试环境为 v22.23.2） |
| MCP 协议 | `@modelcontextprotocol/sdk` | `1.32.3`（服务端与客户端一致） |
| 服务端 Web 框架 | Express | `^4.18.2` |
| 参数校验 | zod | `^3.25.76` |
| 客户端 Web 框架 | Express | `^5.1.0` |
| 大模型 | DeepSeek `deepseek-chat`（OpenAI Chat Completions 兼容） | 由 `DEEPSEEK_*` 环境变量驱动 |
| 测试 | Vitest + `@vitest/coverage-v8` + supertest | `3.2.4` / `3.2.4` / `^7.1.1` |

## 2. 能力与边界

已实现：

- MCP Streamable HTTP 单端点（`POST` / `GET` / `DELETE`），有状态会话、空闲回收、并发上限、Origin 白名单、JSON/SSE 双响应模式；
- 四个 MCP 工具：`getProducts`、`getInventory`、`getOrders`、`purchase`（含库存校验、聚合防超卖、订单自增）；
- 客户端两种形态：CLI（`readline` 交互）与 Web（静态页 + NDJSON 流式事件）；
- 自研客户端传输层 `StreamableHttpTransport`：SSE 增量解析、分块、keep-alive 连接复用、背压、取消、超时、指数退避重试、GET 流重连；
- 五层测试 + 覆盖率门禁 + GitHub Actions + 本地 pre-commit 钩子。

未实现（阅读代码时需注意）：

- **无持久化**：商品/库存/订单全部在进程内存中，重启即丢失，多实例之间不共享；
- **无身份认证**：服务端不校验 `Authorization`，仅做 Origin/CORS 白名单（`Authorization` 头在 CORS 允许列表中，可用于后续扩展）；
- **会话有状态**：多实例部署需要会话粘性（sticky session）；
- **前端仅静态页**：无浏览器级 E2E，UI 只做可访问性冒烟。

## 3. 快速开始

### 3.1 环境要求

| 依赖 | 要求 |
| --- | --- |
| Node.js | `>= 20` |
| npm | 随 Node 提供；本项目用 `npm install --prefix <包目录>` 分别安装根、服务端、客户端 |
| DeepSeek API Key | 必填，仅客户端需要（客户端启动时会校验，缺失即退出） |

### 3.2 安装依赖

```bash
# 仓库根目录执行：一次性安装根目录（测试依赖）+ 服务端 + 客户端
npm run install:all
```

等价于依次执行 `npm install`、`npm install --prefix mcp-shopping-assistant-server`、`npm install --prefix mcp-shopping-assistant-client`。

### 3.3 配置环境变量

```bash
cp mcp-shopping-assistant-server/.env.example mcp-shopping-assistant-server/.env
cp mcp-shopping-assistant-client/.env.example mcp-shopping-assistant-client/.env
# 编辑 mcp-shopping-assistant-client/.env，填入真实的 DEEPSEEK_API_KEY
```

逐项说明见 [7. 配置](#7-配置)。`.env` 已被子包 `.gitignore` 忽略，不要提交真实密钥。

### 3.4 启动

```bash
# 终端 1：服务端（tsx watch，默认 http://localhost:8083）
npm run dev:server

# 终端 2：Web 客户端（tsx watch，默认 http://localhost:3000）
npm run dev:client
```

CLI 形态：

```bash
npm run start --prefix mcp-shopping-assistant-client
```

### 3.5 验证是否跑通

```bash
# 服务端健康检查
curl http://localhost:8083/health

# Web 客户端工具列表（应返回 4 个工具）
curl http://localhost:3000/api/tools
```

浏览器打开 `http://localhost:3000`，可尝试："有哪些商品？"、"商品 2 还有库存吗？"、"帮我买 2 个商品 1，客户张三"、"查一下我的订单"。

### 3.6 生产构建

```bash
npm run build     # 依次构建服务端与客户端（tsc 输出到各自 dist/）
npm start --prefix mcp-shopping-assistant-server          # node dist/index.js
node mcp-shopping-assistant-client/dist/web-client.js     # Web 客户端
```

## 4. 目录结构

```text
mcp-shopping-assistant-agent/
├── mcp-shopping-assistant-server/        # MCP Streamable HTTP 服务端
│   ├── src/
│   │   ├── app.ts                        # createApp（可注入）/ startServer（监听 + 优雅关闭）
│   │   ├── config.ts                     # 环境变量解析与校验
│   │   ├── logger.ts                     # 分级日志
│   │   ├── mcp-server-tools.ts           # createMcpServer：工具注册与参数 Schema
│   │   ├── mcp/session-manager.ts        # 会话生命周期（POST/GET/DELETE、空闲回收、上限）
│   │   ├── services/inventory-service.ts # ShoppingService：商品/库存/订单领域逻辑
│   │   ├── types/index.ts                # 领域类型（纯类型）
│   │   └── index.ts                      # 进程入口
│   ├── .env.example
│   └── README.md
├── mcp-shopping-assistant-client/        # DeepSeek 客户端（CLI + Web）
│   ├── src/
│   │   ├── config.ts                     # DeepSeek / MCP / Web 配置
│   │   ├── logger.ts                     # 与服务端同格式的分级日志
│   │   ├── llm/deepseek-client.ts        # DeepSeek 流式客户端（SSE 缓冲解析 + 工具分片合并）
│   │   ├── agent/shopping-agent.ts       # Agent 编排（多轮工具调用、历史消息清洗）
│   │   ├── mcp/connect.ts                # connectMcpServer：连接封装与 CallOptions
│   │   ├── mcp/streamable-http-transport.ts  # 自研 Streamable HTTP 传输层
│   │   ├── web-server.ts                 # Web API 装配（依赖注入）
│   │   ├── web-client.ts                 # Web 进程入口
│   │   ├── cli-client.ts                 # CLI 进程入口
│   │   ├── utils.ts                      # 工具结果格式化 / 参数解析 / 工具名校验
│   │   └── types.ts                      # 共享类型
│   ├── public/                           # index.html / styles.css / script_sse.js
│   ├── .env.example
│   └── README.md
├── tests/
│   ├── unit/                             # 9 个文件，189 条
│   ├── integration/                      # 4 个文件，62 条
│   ├── e2e/                              # 1 个文件，5 条
│   ├── security/                         # 1 个文件，15 条
│   ├── performance/                      # 1 个文件，7 条
│   └── fixtures/                         # mock-deepseek.ts / fake-llm.ts
├── scripts/
│   ├── quality-gate.mjs                  # 质量门禁（测试 + 覆盖率 + 结论）
│   ├── generate-test-report.mjs          # 生成 docs/test-report.md
│   └── live-smoke.mjs                    # 真实 DeepSeek 连通性冒烟（手动）
├── docs/                                 # 测试设计 / 客户端传输层 / 验证记录 / 自动报告
├── .github/workflows/ci.yml              # CI：typecheck → quality:gate → report
├── .githooks/pre-commit                  # 本地提交前钩子
├── vitest.config.ts                      # 测试底座与覆盖率阈值
└── package.json                          # 根级编排脚本
```

`mcp-client/` 与 `mcp-sse-server/` 是早期示例副本，既不在覆盖率统计范围内，也不被任何测试引用；开发与部署请使用 `mcp-shopping-assistant-*` 两个主包。

## 5. 架构与数据流

```text
浏览器 / CLI
    │  自然语言
    ▼
客户端 Web 层（Express :3000，web-server.ts）
    │  /api/chat(_sse)
    ▼
Agent（shopping-agent.ts，最多 3 轮"模型 ↔ 工具"）
    │  OpenAI 兼容请求（SSE）         │  tool_calls → callTool
    ▼                                 ▼
DeepSeek API（/chat/completions）    McpConnection（connect.ts）
                                      │
                                      ▼
                          StreamableHttpTransport（POST/GET/DELETE /mcp）
                                      │  JSON-RPC 2.0 + SSE
                                      ▼
服务端（Express :8083，app.ts）
    │  会话管理（session-manager.ts，每个会话独立 McpServer）
    ▼
McpServer（mcp-server-tools.ts）→ ShoppingService（内存领域状态）
```

关键设计点：

| 设计 | 原因 |
| --- | --- |
| 每个 MCP 会话独立 `McpServer` + 共享 `ShoppingService` | SDK 的 `Protocol.connect()` 只保留最后一个 transport，复用同一实例会让多客户端消息串台；独立实例保证会话隔离，共享服务保证业务数据一致 |
| 传输层自研、协议层复用 SDK `Client` | 需要可观测、可配置、可单测的背压/取消/超时重试；initialize 与 JSON-RPC 匹配语义已成熟，无需重写 |
| 工具结果以 `role:"tool"` + `tool_call_id` 回填 | 符合 OpenAI 工具调用协议，多工具场景下模型才能正确关联结果 |
| 业务错误以 `isError: true` 返回而非抛异常 | MCP 协议约定；客户端显式识别，避免把失败当成功展示给用户 |
| 下单先聚合校验、后统一扣减 | 修复"同一商品分多条明细导致超卖"与"部分扣减"缺陷 |
| 进程入口与装配分离 | `createApp()` / `createWebServerApp()` 不监听端口，测试可直接注入依赖 |

## 6. 协议与接口

### 6.1 端点

服务端（默认端口 8083，可用 `PORT` 覆盖；MCP 端点路径由 `MCP_ENDPOINT` 决定，默认 `/mcp`）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/health` | 健康检查 |
| `POST` | `/mcp` | 发送 JSON-RPC 消息（`initialize` / `tools/list` / `tools/call` / 通知） |
| `GET` | `/mcp` | 建立 SSE 流，接收服务端主动推送 |
| `DELETE` | `/mcp` | 客户端主动终止会话 |

`/health` 返回字段：

| 字段 | 含义 |
| --- | --- |
| `status` | 固定 `ok` |
| `name` / `version` | 来自 `MCP_SERVER_NAME` / `MCP_SERVER_VERSION` |
| `uptime` | `process.uptime()`（秒） |
| `timestamp` | ISO 8601 时间戳 |
| `connections` / `sessions` | 当前活跃会话数（`connections` 为兼容旧监控保留的同值字段） |
| `transport` | 固定 `streamable-http` |
| `endpoint` | 实际生效的 MCP 端点路径 |

传输方式遵循 Streamable HTTP（MCP 2025-03-26 引入的传输规范）；仓库内集成测试以 `protocolVersion: "2025-06-18"` 完成握手。

### 6.2 握手与调用流程

1. 客户端 `POST /mcp` 发送 `initialize`，`Accept` 必须同时包含 `application/json` 与 `text/event-stream`，否则返回 `406`；
2. 服务端在响应头返回 `Mcp-Session-Id`（UUID），后续请求必须回传；
3. 客户端发送 `notifications/initialized` 完成握手，服务端返回 `202 Accepted`；
4. 之后的 `tools/list` / `tools/call` 复用同一会话；
5. 会话结束方式：客户端 `DELETE /mcp`，或空闲超时（`MCP_SESSION_IDLE_TIMEOUT`）被后台清扫回收。

无会话时的分流规则：仅允许 `POST` + `initialize` 建新会话，其余返回 `400`；会话 ID 未知返回 `404`（客户端应重新 `initialize`）。

### 6.3 curl 示例

```bash
# 1) 初始化：从响应头读取 Mcp-Session-Id
curl -i -X POST http://localhost:8083/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"1.0.0"}}}'

# 2) 完成握手（返回 202）
curl -i -X POST http://localhost:8083/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Mcp-Session-Id: <SESSION_ID>' \
  -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'

# 3) 查询工具列表（默认 SSE 响应）
curl -s -X POST http://localhost:8083/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Mcp-Session-Id: <SESSION_ID>' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'

# 4) 调用工具：下单
curl -s -X POST http://localhost:8083/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Mcp-Session-Id: <SESSION_ID>' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"purchase","arguments":{"customerName":"张三","items":[{"productId":1,"quantity":2}]}}}'

# 5) 结束会话
curl -i -X DELETE http://localhost:8083/mcp -H 'Mcp-Session-Id: <SESSION_ID>'
```

响应编码：默认 `text/event-stream`（`MCP_JSON_RESPONSE=false`）；设置 `MCP_JSON_RESPONSE=true` 后以 `application/json` 直接返回，便于网关或简单脚本集成。

### 6.4 状态码与 JSON-RPC 错误码

| HTTP | JSON-RPC `error.code` | 场景 |
| --- | --- | --- |
| `200` | — | 请求处理成功（SSE 或 JSON 响应） |
| `202` | — | 通知类消息（如 `notifications/initialized`）已接收 |
| `400` | `-32700` | 请求体不是合法 JSON |
| `400` | `-32600` | 无会话且首个请求不是 `initialize` |
| `400` | `-32000` | 缺少 `Mcp-Session-Id`、不支持的 `MCP-Protocol-Version` |
| `403` | `-32000` | `Origin` 不在白名单 |
| `404` | `-32001` | 会话不存在或已过期 |
| `404` | — | 路径不存在（`{ "error": "接口不存在", "path": "..." }`） |
| `406` | `-32000` | `Accept` 未同时声明 `application/json` 与 `text/event-stream` |
| `413` | `-32000` | 请求体超过 `MAX_MESSAGE_BYTES` |
| `500` | `-32603` | 服务端内部错误（不返回堆栈） |
| `503` | `-32000` | 活跃会话数达到 `MCP_MAX_SESSIONS` |

### 6.5 Web 客户端 API（默认 3000）

| 方法 | 路径 | 说明 | 主要错误码 |
| --- | --- | --- | --- |
| `GET` | `/api/tools` | 返回 `{ tools }`（OpenAI 兼容工具定义） | `503` MCP 不可用 |
| `POST` | `/api/call-tool` | body `{ name, args }`，白名单校验后调用 | `400` 名称/参数非法、`404` 工具未注册、`502` 调用失败 |
| `POST` | `/api/chat` | 非流式，返回 `{ response, toolCalls }` | `400` 消息非法、`500` 处理失败 |
| `POST` | `/api/chat_sse` | 流式，`application/x-ndjson` | `400` 消息非法、流内 `error` 事件 |
| `GET` | `/` 与静态资源 | `public/` 下的页面与样式 | — |

`/api/chat_sse` 事件顺序：`stream_start` → `thinking_update` / `text_delta` / `tool_call_request` / `tool_call_result` → `stream_end`；出错时在流内追加 `error` 与 `stream_end`。消息长度上限 4000 字符，请求体上限 256KB（超出 `413`）。

## 7. 配置

以两个子包的 `.env.example` 为准；所有非法或越界值都会回退到安全默认值，不会阻断启动。

### 7.1 服务端（`mcp-shopping-assistant-server/.env`）

| 变量 | 默认值 | 取值 | 作用 |
| --- | --- | --- | --- |
| `PORT` | `8083` | 1 ~ 65535 | HTTP 监听端口 |
| `ALLOWED_ORIGINS` | 未设置时为 `*` | `*` 或逗号分隔来源列表 | CORS 白名单，同时用于 `/mcp` 的 Origin 强校验（例值 `http://localhost:3000`） |
| `LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` / `silent` | 日志级别 |
| `MCP_ENDPOINT` | `/mcp` | 必须以 `/` 开头、不含空白 | MCP 单端点路径 |
| `SSE_KEEPALIVE_INTERVAL` | `15000` | 0 ~ 300000 | SSE 流保活间隔（毫秒），`0` 关闭；兼容旧名 `HEARTBEAT_INTERVAL`（两者同时存在时优先本变量） |
| `MCP_SESSION_IDLE_TIMEOUT` | `1800000` | 10000 ~ 86400000 | 会话空闲超时（毫秒），超时自动回收 |
| `MCP_MAX_SESSIONS` | `100` | 1 ~ 10000 | 最大并发会话数，超出返回 `503` |
| `MCP_JSON_RESPONSE` | `false` | `true`/`false`（兼容 `1/0`、`yes/no`、`on/off`） | `true` 时用 JSON 直接响应，`false` 用 SSE 流 |
| `MAX_MESSAGE_BYTES` | `1048576` | 1024 ~ 10485760 | 单条 MCP 报文上限（字节），超出 `413` |
| `MCP_SERVER_NAME` | `mcp-shopping-assistant-server` | 字符串 | MCP 服务名（`/health` 与 initialize 响应） |
| `MCP_SERVER_VERSION` | `1.0.0` | 字符串 | MCP 服务版本 |

### 7.2 客户端（`mcp-shopping-assistant-client/.env`）

| 变量 | 默认值 | 取值 | 作用 |
| --- | --- | --- | --- |
| `MCP_SERVER_URL` | `http://localhost:8083/mcp` | http/https URL | MCP 端点地址，非法值回退默认 |
| `MCP_REQUEST_TIMEOUT_MS` | `60000` | 1000 ~ 600000 | 单次 POST 请求超时 |
| `MCP_CONNECT_TIMEOUT_MS` | `10000` | 500 ~ 60000 | TCP 建连超时 |
| `MCP_MAX_RETRIES` | `2` | 0 ~ 10 | `initialize` 与 GET 流最大重试次数 |
| `MCP_RETRY_BASE_DELAY_MS` | `500` | 50 ~ 10000 | 指数退避基础值 |
| `MCP_MAX_EVENT_BYTES` | `4194304` | 1024 ~ 16777216 | 单个 SSE 事件上限 |
| `MCP_HIGH_WATER_MARK` | `256` | 1 ~ 10000 | 背压队列高水位 |
| `MCP_KEEP_ALIVE_MAX_SOCKETS` | `8` | 1 ~ 128 | keep-alive 连接池最大连接数 |
| `DEEPSEEK_API_KEY` | 空 | `sk-...` | 必填；缺失时启动即失败并给出配置指引 |
| `DEEPSEEK_BASE_URL` | `https://api.deepseek.com` | URL 或主机名 | 自动补 `https://`、去尾部斜杠，兼容带 `/v1` |
| `DEEPSEEK_MODEL` | `deepseek-chat` | 模型名 | 调用的模型 |
| `LLM_MAX_TOKENS` | `4096` | 1 ~ 8192 | 单次响应最大 token |
| `LLM_TEMPERATURE` | `0.3` | 0 ~ 2 | 采样温度（支持小数） |
| `LLM_TIMEOUT_MS` | `60000` | 1000 ~ 600000 | 单次模型请求超时 |
| `PORT` | `3000` | 1 ~ 65535 | Web 客户端监听端口 |
| `LOG_LEVEL` | `info` | 同上 | 日志级别 |

> 客户端的 `PORT` 与服务端的 `PORT` 含义不同：前者是 Web 页面端口，后者是 MCP 服务端口，两者分别在各子包内读取。

## 8. 开发与构建

仓库根目录脚本（`package.json`）：

| 命令 | 作用 |
| --- | --- |
| `npm run install:all` | 安装根目录、服务端、客户端依赖 |
| `npm run dev:server` | 启动服务端开发模式（`tsx watch src/app.ts`） |
| `npm run dev:client` | 启动 Web 客户端开发模式（`tsx watch src/web-client.ts`） |
| `npm run build` | 构建服务端与客户端（`tsc` → 各自 `dist/`） |
| `npm run typecheck` | 三份 tsconfig 全量类型检查（根 tests、server、client） |
| `npm test` | 全量测试（不生成覆盖率） |
| `npm run test:unit` / `test:integration` / `test:e2e` / `test:security` / `test:performance` | 按层执行 |
| `npm run test:coverage` | 全量 + 覆盖率（低于阈值以非 0 退出） |
| `npm run test:watch` | 监听模式 |
| `npm run test:ci` | 覆盖率 + JSON 结果输出到 `reports/test-results.json` |
| `npm run quality:gate` | 质量门禁（测试 + 覆盖率 + 结论） |
| `npm run test:report` | 生成 `docs/test-report.md`（自动生成，勿手改） |
| `npm run smoke:live` | 真实 DeepSeek 连通性冒烟（读取客户端 `.env`，手动执行） |
| `npm run hooks:install` | 启用 `.githooks` 作为 pre-commit 钩子 |

子包脚本：

| 包 | 命令 | 作用 |
| --- | --- | --- |
| server | `npm run dev` | `tsx watch src/app.ts` |
| server | `npm run build` / `npm start` | `tsc` / `node dist/index.js` |
| server | `npm run inspect` | 启动 `@modelcontextprotocol/inspector` |
| server | `npm run typecheck` | `tsc --noEmit` |
| client | `npm run dev-web` / `npm run start-web` | Web 客户端（watch / 单次） |
| client | `npm run dev` / `npm run start` | CLI 客户端（watch / 单次） |
| client | `npm run build` / `npm run typecheck` | 构建 / 类型检查 |

两份 `tsconfig.json` 均为 `target: ES2020`、`module/moduleResolution: NodeNext`、`strict: true`，因此源码内相对导入必须带 `.js` 后缀；`vitest.config.ts` 中的解析插件会把它映射回 `.ts`，测试无需编译。

## 9. 部署

1. 进程托管：用 systemd / PM2 托管 `node mcp-shopping-assistant-server/dist/index.js` 与 `node mcp-shopping-assistant-client/dist/web-client.js`，配置自动重启；
2. 反向代理：Nginx 等需支持 SSE —— 对 `/mcp` 关闭响应缓冲（`proxy_buffering off`）并放宽 `proxy_read_timeout`，否则长耗时工具调用会被判定为空闲；
3. 客户端地址：设置 `MCP_SERVER_URL=https://<域名>/mcp`；
4. 跨域：生产环境显式配置 `ALLOWED_ORIGINS` 白名单，不要使用 `*`；
5. 多实例：Streamable HTTP 为有状态会话，多副本部署需要会话粘性，或先以单实例 + 共享存储（当前实现为内存）方式运行；
6. 探活：`GET /health`，结合 `sessions` 观察会话数量；
7. 密钥：仅通过环境变量注入，不写入镜像或仓库。

## 10. 测试

### 10.1 分层与规模

| 测试层 | 目录 | 文件数 | 用例数 | 覆盖重点 |
| --- | --- | --- | --- | --- |
| 单元 | `tests/unit` | 9 | 189 | 配置解析、日志、领域服务、SSE 解析、传输层、连接封装、Agent、工具函数 |
| 集成 | `tests/integration` | 4 | 62 | MCP 工具接口、Streamable HTTP 协议一致性、服务端 HTTP、Web API |
| 端到端 | `tests/e2e` | 1 | 5 | HTTP + Agent + Mock DeepSeek + MCP 全链路 |
| 安全 | `tests/security` | 1 | 15 | 输入校验、超卖、越权、注入、原型污染、信息泄露 |
| 性能 | `tests/performance` | 1 | 7 | 工具调用 P95、/health 并发、Agent 编排耗时、内存增长 |

合计 **278** 条，当前全部通过。分层矩阵、断言清单与 Mock 管理见[测试设计文档](docs/test-design.md)。

### 10.2 覆盖率门禁

`vitest.config.ts` 阈值：行 `90%`、分支 `85%`、函数 `85%`、语句 `90%`。统计范围为两个子包 `src/**/*.ts`，排除纯类型文件（`**/types.ts`、`**/types/**`）与三个进程入口（`server/src/index.ts`、`client/src/cli-client.ts`、`client/src/web-client.ts`）。

最近一次实测（与 `coverage/coverage-summary.json` 一致）：

| 指标 | 阈值 | 实测 |
| --- | --- | --- |
| 行 | 90% | 93.28% |
| 语句 | 90% | 93.28% |
| 分支 | 85% | 约 86.4% |
| 函数 | 85% | 93.25% |

用例结果：278 通过 / 0 失败。详细数字见自动生成的[测试报告](docs/test-report.md)。

### 10.3 门禁执行点

| 环节 | 内容 |
| --- | --- |
| CI（`.github/workflows/ci.yml`） | push 到 `main`/`master`/`develop`、任意 PR、手动触发；`npm ci`（根 + 两个子包）→ `npm run typecheck` → `npm run quality:gate` → `npm run test:report` → 上传 `reports/`、`coverage/`、`docs/test-report.md` |
| 本地 pre-commit（`.githooks/pre-commit`） | 三份 tsconfig 类型检查 → `node scripts/quality-gate.mjs`；临时跳过用 `git commit --no-verify`（不建议） |
| 手动 | `npm run quality:gate` |

`scripts/quality-gate.mjs` 先跑 `vitest run --coverage`（阈值触发非 0 退出），再校验 `coverage/coverage-summary.json` 四项指标与 `reports/test-results.json` 的失败数，全部通过才输出"质量门禁通过"。

## 11. 安全设计

| 面 | 措施 |
| --- | --- |
| 网络入口 | CORS 白名单；`/mcp` 额外做 Origin 强校验（无 Origin 的非浏览器客户端放行，用于防御 DNS rebinding / CSRF） |
| 资源耗尽 | 单条报文上限（服务端默认 1MB、Web 默认 256KB）、SSE 事件上限（客户端 4MB）、会话并发上限、空闲会话回收 |
| 会话 | `Mcp-Session-Id` 由 `randomUUID()` 生成；未知会话直接 `404` |
| 参数校验 | `purchase` 在协议层用 zod 限定正整数与长度；领域层再做一次兜底校验 |
| 业务一致性 | 同一商品聚合后校验库存；校验全部通过才统一扣减（失败无副作用） |
| 数据泄露 | 查询返回深拷贝；错误响应不含堆栈；`x-powered-by` 关闭，返回 `X-Content-Type-Options: nosniff` 与 `Referrer-Policy: no-referrer` |
| 注入 | Web 层工具名白名单 `^[A-Za-z][A-Za-z0-9_]{0,63}$`；历史消息只保留 `user`/`assistant` 且限制条数与长度，阻断 `system`/`tool` 角色注入 |
| 取消 | 客户端在 `AbortSignal` 触发时发送 `notifications/cancelled` 并销毁 HTTP 连接 |
| 密钥 | 仅在客户端通过环境变量读取；日志不打印 Key |

已知边界：服务端不做身份认证与速率限制，公网部署必须叠加网关侧的鉴权与限流。

## 12. 常见问题排查

| 现象 | 可能原因 | 处理 |
| --- | --- | --- |
| 客户端启动即退出，提示缺少 `DEEPSEEK_API_KEY` | 未创建或未填写客户端 `.env` | `cp mcp-shopping-assistant-client/.env.example .env` 后填入 Key |
| `GET /api/tools` 返回 `503` | 服务端未启动、`MCP_SERVER_URL` 错误 | 先 `curl http://localhost:8083/health` 确认，再检查地址与端口 |
| `连接 MCP 服务失败 ... ECONNREFUSED` | 服务端未监听或端口不匹配 | 检查服务端 `PORT` 与客户端 `MCP_SERVER_URL` |
| 服务端返回 `406` | `Accept` 未同时包含 `application/json` 与 `text/event-stream` | 使用官方客户端或按 6.3 的 curl 补齐请求头 |
| 服务端返回 `404` 且错误码 `-32001` | 会话被回收（空闲超时）或已 `DELETE` | 重新 `initialize`；必要时调大 `MCP_SESSION_IDLE_TIMEOUT` |
| 服务端返回 `403` | `Origin` 不在 `ALLOWED_ORIGINS` | 把实际来源加入白名单（逗号分隔） |
| 服务端返回 `413` | 报文超过 `MAX_MESSAGE_BYTES` / Web 请求体超过 256KB | 缩小报文或调大上限 |
| 服务端返回 `503` | 活跃会话数达到 `MCP_MAX_SESSIONS` | 排查会话泄漏，或调大上限 |
| 模型返回 `401` / `402` | Key 无效 / 余额不足 | 先执行 `npm run smoke:live` 定位 |
| 工具调用偶发超时 | 服务端耗时过长或代理缓冲 | 调大 `MCP_REQUEST_TIMEOUT_MS`；代理侧关闭缓冲、放宽读超时 |
| `SSE 流在返回响应前已结束` / `SessionExpiredError` | 会话失效或服务端中断 | 重新建连；确认服务端日志中的会话回收记录 |
| 端口被占用 | 8083 或 3000 已被占用 | 修改对应子包 `.env` 的 `PORT`，并同步 `MCP_SERVER_URL` |
| 覆盖率不达标 | 新增分支未覆盖 | 查看 `coverage/lcov-report/index.html` 定位未覆盖行，补用例而不是下调阈值 |

## 13. 迁移说明（SSE → Streamable HTTP）

| 旧版（SSE 传输） | 当前（Streamable HTTP） |
| --- | --- |
| `GET /sse` 建立长连接 | `POST /mcp` 发送 `initialize` |
| `POST /messages?sessionId=<ID>` | `POST /mcp` + 请求头 `Mcp-Session-Id` |
| `sessionId` 放在查询参数 | `Mcp-Session-Id` 请求/响应头 |
| 只有 SSE 一种响应形态 | 默认 SSE 流，可切 JSON（`MCP_JSON_RESPONSE=true`） |
| 客户端使用 `SSEClientTransport` | 客户端使用自研 `StreamableHttpTransport`（SDK `Client` 不变） |
| 旧配置 `HEARTBEAT_INTERVAL` | 语义升级为 SSE 保活间隔，新名 `SSE_KEEPALIVE_INTERVAL`，旧名仍兼容 |

旧 SSE 端点已下线，访问返回 `404`（集成测试 `旧版 SSE 端点应已下线并返回 404` 覆盖该行为）。迁移时还需要：把客户端的服务地址改为 `.../mcp`；会话改为通过请求头传递；反向代理按 SSE 长连接配置缓冲与超时。

## 14. 文档索引

| 文档 | 内容 |
| --- | --- |
| [mcp-shopping-assistant-server/README.md](mcp-shopping-assistant-server/README.md) | 服务端配置、端点、会话生命周期、工具与状态码 |
| [mcp-shopping-assistant-client/README.md](mcp-shopping-assistant-client/README.md) | 客户端模块职责、配置、CLI/Web 使用、Agent 编排 |
| [docs/streamable-http-client.md](docs/streamable-http-client.md) | 客户端传输层架构、API 示例、参数表、错误类型、FAQ |
| [docs/test-design.md](docs/test-design.md) | 测试策略、分层、断言矩阵、Mock 管理、门禁 |
| [docs/live-verification.md](docs/live-verification.md) | 真实 DeepSeek 与 Streamable HTTP 链路验证记录 |
| [docs/test-report.md](docs/test-report.md) | 自动生成的正式测试报告（`npm run test:report`） |

## 15. License

MIT，见 [LICENSE](LICENSE)。
