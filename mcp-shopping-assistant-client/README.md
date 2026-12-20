# mcp-shopping-assistant-client

智能商城 **MCP 客户端**：接入 DeepSeek `deepseek-chat`，通过 MCP Streamable HTTP 调用服务端的商品/库存/订单/购买工具，提供 CLI 与 Web 两种形态。

- 协议层：`@modelcontextprotocol/sdk` 1.32.3 的 `Client`；
- 传输层：自研 `StreamableHttpTransport`（SSE 增量解析、keep-alive 复用、背压、取消、超时、指数退避重试、GET 流重连）；
- Web 层：Express 5，`/api/tools`、`/api/call-tool`、`/api/chat`、`/api/chat_sse`（NDJSON 流式）。

仓库整体说明见[根 README](../README.md)；传输层细节见[客户端 Streamable HTTP 模块说明](../docs/streamable-http-client.md)。

## 1. 模块职责

| 文件 | 职责 |
| --- | --- |
| `src/config.ts` | 解析 `MCP_*`、`DEEPSEEK_*`、`LLM_*`、`PORT`、`LOG_LEVEL`；提供 `assertLlmConfig`、`toMcpTransportOptions` |
| `src/logger.ts` | 与服务端同格式的分级日志（`debug/info/warn/error/silent`），测试默认 `silentLogger` |
| `src/llm/deepseek-client.ts` | DeepSeek 流式客户端：`fetch` + SSE 缓冲解析、`tool_calls` 分片按 `index` 合并、超时与取消 |
| `src/agent/shopping-agent.ts` | Agent 编排：最多 3 轮"模型 ↔ 工具"，历史消息清洗，工具结果按 `role:"tool"` 回填 |
| `src/mcp/connect.ts` | `connectMcpServer`：URL 校验、连接生命周期、`CallOptions` → SDK 请求参数 |
| `src/mcp/streamable-http-transport.ts` | 自研传输层：HTTP/SSE、分块、会话头、连接池、背压、取消、重试、独立 GET 流 |
| `src/web-server.ts` | Web API 装配（依赖注入，可直接用 supertest 测） |
| `src/web-client.ts` | Web 进程入口：`assertLlmConfig` → 连接 MCP → 装配 Agent → 监听端口 |
| `src/cli-client.ts` | CLI 入口：`readline` 交互，`exit` 退出 |
| `src/utils.ts` | `formatToolResult`、`toOpenAiTools`、`parseToolArguments`、`extractToolResultError`、`isValidToolName` |
| `src/types.ts` | 聊天协议与 MCP 工具的共享类型（纯类型） |

## 2. 配置

```bash
cp .env.example .env
```

| 变量 | 默认值 | 合法范围 | 作用 |
| --- | --- | --- | --- |
| `MCP_SERVER_URL` | `http://localhost:8083/mcp` | http/https URL | MCP 端点地址；非法或非 http(s) 回退默认 |
| `MCP_REQUEST_TIMEOUT_MS` | `60000` | 1000 ~ 600000 | 单次 POST 请求超时 |
| `MCP_CONNECT_TIMEOUT_MS` | `10000` | 500 ~ 60000 | TCP 建连超时（不含 SSE 长连接阶段） |
| `MCP_MAX_RETRIES` | `2` | 0 ~ 10 | `initialize` 与 GET 流最大重试次数 |
| `MCP_RETRY_BASE_DELAY_MS` | `500` | 50 ~ 10000 | 指数退避基础值 |
| `MCP_MAX_EVENT_BYTES` | `4194304` | 1024 ~ 16777216 | 单个 SSE 事件上限 |
| `MCP_HIGH_WATER_MARK` | `256` | 1 ~ 10000 | 背压队列高水位 |
| `MCP_KEEP_ALIVE_MAX_SOCKETS` | `8` | 1 ~ 128 | keep-alive 连接池最大连接数 |
| `DEEPSEEK_API_KEY` | 空 | `sk-...` | 必填；缺失时 `main()` 立即抛错并提示配置方式 |
| `DEEPSEEK_BASE_URL` | `https://api.deepseek.com` | URL 或主机名 | 自动补 `https://`、去掉尾部斜杠，兼容 `${baseUrl}/v1` |
| `DEEPSEEK_MODEL` | `deepseek-chat` | 模型名 | 调用模型 |
| `LLM_MAX_TOKENS` | `4096` | 1 ~ 8192 | 单次响应最大 token |
| `LLM_TEMPERATURE` | `0.3` | 0 ~ 2 | 采样温度 |
| `LLM_TIMEOUT_MS` | `60000` | 1000 ~ 600000 | 单次模型请求超时 |
| `PORT` | `3000` | 1 ~ 65535 | Web 客户端端口（与 MCP 服务端端口无关） |
| `LOG_LEVEL` | `info` | `debug`/`info`/`warn`/`error`/`silent` | 日志级别 |

所有非法值都会回退默认值；唯一强制项是 `DEEPSEEK_API_KEY`。

## 3. 运行

```bash
npm install
npm run start-web   # Web 客户端：http://localhost:3000（单次）
npm run dev-web     # Web 客户端：tsx watch
npm run start       # CLI 客户端（单次）
npm run dev         # CLI 客户端：tsx watch
npm run build       # tsc → dist/（入口 dist/web-client.js、dist/cli-client.js）
npm run typecheck   # tsc --noEmit
```

前置条件：服务端已启动（默认 `http://localhost:8083`），且 `MCP_SERVER_URL` 指向其 `/mcp` 端点。

Web 端可直接用浏览器访问；也可用 HTTP 接口：

```bash
curl http://localhost:3000/api/tools

curl -X POST http://localhost:3000/api/chat \
  -H 'Content-Type: application/json' \
  -d '{"message":"有哪些商品？","history":[]}'

curl -N -X POST http://localhost:3000/api/chat_sse \
  -H 'Content-Type: application/json' \
  -d '{"message":"商品1多少钱？","history":[]}'
```

CLI 交互提示：`请输入您的问题 (输入 "exit" 结束)`，输入 `exit` 退出。

## 4. 数据流与运行行为

```text
用户消息
  → Web/CLI 层参数校验（非空、长度 ≤ 4000）
  → Agent：system prompt + 清洗后的历史 + 用户消息
  → DeepSeek /chat/completions（stream=true）
      · 无 tool_calls → 直接返回正文
      · 有 tool_calls → 执行 MCP 工具 → 以 role:"tool" 回填 → 进入下一轮（最多 3 轮）
  → 最终正文 + 工具调用记录
```

| 行为 | 实现细节 |
| --- | --- |
| MCP 连接 | 懒加载 + 单飞（single-flight）：并发请求只触发一次连接；失败不缓存，下次请求重试 |
| 工具列表 | Web 端每轮对话前重新 `listTools`，服务端新增工具无需重启客户端；列表结果转为 OpenAI 工具定义 |
| 轮次上限 | `maxToolRounds` 默认 3；达到上限时输出"工具调用轮次已达上限，正在总结结果..."并收尾 |
| 消息长度 | 用户单条消息上限 4000 字符（Agent 与 Web 层一致） |
| 历史清洗 | 只保留 `user` / `assistant` 且 `content` 为字符串的消息，单条截断 4000 字符，默认保留最近 20 条 |
| 工具失败 | 参数非法 JSON、工具异常、MCP `isError: true` 都会作为 `tool` 消息回填，模型可继续推理 |
| 事件广播 | `text_delta`、`reasoning_delta`、`thinking_update`、`tool_call_request`、`tool_call_result`、`error` |
| 流式响应 | `/api/chat_sse` 输出 `application/x-ndjson`，逐行 `JSON.stringify(event) + "\n"`，并设置 `X-Accel-Buffering: no` |

## 5. 连接层 API

```ts
import { connectMcpServer } from './mcp/connect.js';

const connection = await connectMcpServer('http://localhost:8083/mcp', {
  name: 'my-agent',
  version: '1.0.0',
  transport: {
    requestTimeoutMs: 60_000,
    maxRetries: 2,
    highWaterMark: 256,
    keepAliveMaxSockets: 8,
  },
});

const tools = await connection.listTools();
const products = await connection.callTool('getProducts', {});
const order = await connection.callTool(
  'purchase',
  { customerName: '张三', items: [{ productId: 1, quantity: 1 }] },
  { timeoutMs: 30_000 },
);
await connection.close();
```

| 类型 | 字段 / 方法 |
| --- | --- |
| `ConnectOptions` | `name?`、`version?`、`logger?`、`transport?`（透传给传输层，自动补齐 `url` 与 `logger`） |
| `McpConnection` | `serverUrl`、`sessionId?`、`listTools(options?)`、`callTool(name, args, options?)`、`close()` |
| `CallOptions` | `signal?: AbortSignal`（触发后 SDK 发送 `notifications/cancelled` 并中断 HTTP）、`timeoutMs?: number`（覆盖 SDK 单次请求超时） |

`connectMcpServer` 会先校验 URL：非法地址抛 `MCP 服务地址非法: <url>（示例: http://localhost:8083/mcp）`，非 http/https 抛 `MCP 服务地址协议不支持`；握手失败时先关闭传输层再抛出带地址与原因的 `连接 MCP 服务失败: ...`。

## 6. DeepSeek 客户端要点

| 要点 | 说明 |
| --- | --- |
| 请求地址 | `${DEEPSEEK_BASE_URL}/chat/completions`，尾部斜杠不会产生双斜杠 |
| 请求体 | `model`、`messages`、`stream: true`、`max_tokens`、`temperature`；仅当有工具时才附加 `tools` 与 `tool_choice: 'auto'` |
| SSE 解析 | 按块读取 + 缓冲区逐行处理，`data:` 行解析 JSON，忽略 `[DONE]` 与空行；单行脏数据只记日志不中断流 |
| 工具分片 | `tool_calls` 按 `index` 累积合并（`arguments` 字符串拼接），结束前过滤 `name` 为空的分片 |
| 推理内容 | 支持 `reasoning_content`，通过 `onReasoningDelta` 增量回调 |
| 超时/取消 | 内部 `AbortController` 合并业务 `signal` 与 `LLM_TIMEOUT_MS`；统一抛 `LlmApiError` |
| 错误信息 | `LlmApiError` 携带 `status` 与最多 300 字符的响应片段，便于定位 401/402 |

## 7. 测试

测试位于仓库根目录：

```bash
cd ..
npm run test:unit          # 单元测试
npm run test:integration   # Web API 集成测试
npm run test:e2e           # 全链路 E2E（Mock DeepSeek）
npm run test:coverage      # 全量 + 覆盖率
```

与本客户端直接相关的用例文件：

| 文件 | 用例数 | 重点 |
| --- | --- | --- |
| `tests/unit/streamable-http-transport.test.ts` | 26 | 分块解析、连接复用、背压、取消、超时、重试、GET 流重连、关闭 |
| `tests/unit/deepseek-client.test.ts` | 23 | 请求构造、SSE 聚合、跨 chunk 分片合并、脏数据、超时/取消 |
| `tests/unit/agent.test.ts` | 17 | 单轮/多轮、`role:"tool"` 回填、`isError`、轮次上限、历史清洗 |
| `tests/unit/config.client.test.ts` | 18 | 默认值、URL 归一化、数值范围、`assertLlmConfig` |
| `tests/unit/utils.test.ts` | 19 | 结果格式化、工具转换、参数解析、业务错误识别、工具名校验 |
| `tests/unit/mcp-connect.test.ts` | 4 | 正常握手链路、非法 URL、协议不支持、服务不可达 |
| `tests/integration/web-api.test.ts` | 24 | 工具列表、直接调用、NDJSON 流、非流式聊天、静态资源与安全 |
| `tests/e2e/shopping-flow.test.ts` | 5 | 真实 HTTP + Mock DeepSeek + MCP 全链路下单与异常收尾 |

## 8. 常见问题

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 启动即报 `缺少 DEEPSEEK_API_KEY` | 未配置客户端 `.env` | 复制 `.env.example` 并填写 Key |
| `/api/tools` 返回 `503` | MCP 服务未启动或地址错误 | `curl http://localhost:8083/health` 确认后检查 `MCP_SERVER_URL` |
| `连接 MCP 服务失败 ... ECONNREFUSED` | 端口/主机不可达 | 核对服务端 `PORT` 与客户端 `MCP_SERVER_URL` |
| 收到 `SessionExpiredError` | 会话被回收或 `DELETE` | 重新调用 `connectMcpServer` 建新会话 |
| 工具调用偶发超时 | 服务端耗时长、代理缓冲 | 调大 `MCP_REQUEST_TIMEOUT_MS`；代理关闭缓冲 |
| `/api/chat_sse` 首字很慢 | 反代缓冲 | 已设置 `X-Accel-Buffering: no`，同时确认代理关闭 `proxy_buffering` |
| 流里出现 `error` 事件 | 模型或工具异常 | 看事件 `message`；`401/402` 先跑 `npm run smoke:live` 定位 |
| 模型回答与库存不符 | 模型未调用工具 | 系统提示词已要求事实必须来自工具；可检查工具是否成功注册（日志"工具注册完成，共 N 个"） |

## 9. 设计取舍

1. **自研传输层**：SDK 传输层不暴露背压、请求级取消与重试策略，无法做可观测与确定性测试；协议语义仍交给 SDK `Client`；
2. **默认不重试工具调用**：`purchase` 非幂等，自动重试可能重复下单，需显式开启 `retryPostRequests`；
3. **历史消息强清洗**：前端传入的 history 可被篡改，只接受 `user` / `assistant` 纯文本，阻断 system 提示词注入与伪造工具结果；
4. **每轮对话新建 Agent**：以工具列表变化为准，避免长期持有过期定义；连接与工具列表复用同一连接实例。
