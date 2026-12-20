# 客户端 Streamable HTTP 通信模块

> 代码位置：`mcp-shopping-assistant-client/src/mcp/`
> 传输实现：`streamable-http-transport.ts`（基于 Node.js `http` / `https` 自主实现）
> 协议实现：`@modelcontextprotocol/sdk` 1.32.3 的 `Client` / `Protocol`
> 上层封装：`connect.ts`（`connectMcpServer` → `McpConnection`）

## 1. 模块定位

本模块回答"客户端如何与 MCP 服务端通信"，向上只暴露三个能力，Agent 与 Web 层不感知 HTTP、SSE、会话与重试细节：

```ts
interface McpConnection {
  readonly serverUrl: string;
  readonly sessionId?: string;
  listTools(options?: CallOptions): Promise<McpToolDefinition[]>;
  callTool(name: string, args: Record<string, unknown>, options?: CallOptions): Promise<unknown>;
  close(): Promise<void>;
}

interface CallOptions {
  signal?: AbortSignal;   // 触发后发送 notifications/cancelled 并中断 HTTP
  timeoutMs?: number;     // 覆盖 SDK 单次请求超时
}
```

## 2. 分层架构

```text
Agent / Web API / CLI
  └── McpConnection（connect.ts）
        ├── URL 校验、连接生命周期、CallOptions → SDK RequestOptions
        └── SDK Client（initialize、请求/响应 id 匹配、通知与取消语义）
              └── StreamableHttpTransport（自研）
                    ├── HTTP 请求 + keep-alive Agent（http/https 各一个）
                    ├── SseParser（增量解析，支持任意 chunk 边界）
                    ├── 有界消息队列 + pause/resume 背压
                    ├── AbortController（单请求取消 + 传输级取消）
                    ├── 请求超时 / 建连超时 / 指数退避重试
                    └── 独立 GET SSE 流 + Last-Event-ID 断线重连
```

| 层 | 负责 | 不负责 |
| --- | --- | --- |
| `connect.ts` | URL 校验、连接建立与关闭、把 `CallOptions` 转成 `RequestOptions` | HTTP/SSE 细节 |
| SDK `Client` | initialize 握手、JSON-RPC 请求 id 匹配、通知与取消、工具 schema | 网络传输 |
| `StreamableHttpTransport` | HTTP/SSE、分块、会话头、连接池、背压、取消、超时、重试、重连 | 业务语义 |

## 3. 协议交互

### 3.1 建立会话

```text
Client                   Transport                        Server
  │ connect()               │                               │
  │────────────────────────>│ start()                       │
  │ initialize              │ POST /mcp                     │
  │────────────────────────>│──────────────────────────────>│
  │                         │ 200 + Mcp-Session-Id + (SSE)  │
  │                         │<──────────────────────────────│
  │<────────────────────────│ SSE 解析 → onmessage(result)  │
  │ notifications/initialized（POST → 202）                 │
  │────────────────────────>│──────────────────────────────>│
  │                         │ GET /mcp（独立 SSE 流）        │
  │                         │──────────────────────────────>│
```

要点：

- `initialize` 请求**不携带** `Mcp-Session-Id` 与 `MCP-Protocol-Version`；
- 会话 ID 从响应头 `Mcp-Session-Id` 中捕获并用于后续所有请求；
- 协议版本由 SDK 在握手后通过 `setProtocolVersion()` 回填，后续请求携带 `MCP-Protocol-Version`；
- 独立 GET 流在每次 `initialize` 处理完成后尝试建立（`startStandaloneStream`）。

### 3.2 发送消息（`send`）

| 消息类型 | 行为 |
| --- | --- |
| `notifications/cancelled` | 先转发取消通知，再中断目标请求的 HTTP 连接 |
| 其他通知 / 响应 | POST 后通常得到 `202`，无需等待业务结果 |
| 请求（`initialize` / `tools/list` / `tools/call`） | POST 后按 `Content-Type` 解析 JSON 或 SSE，并把消息交给 `onmessage` |

POST 响应分支：

| 响应 | 处理 |
| --- | --- |
| `202 Accepted` | `res.resume()` 后返回；若为 `initialize` 则启动 GET 流 |
| `404` 且已有会话、非 `initialize` | 清空 `sessionId` 并抛 `SessionExpiredError` |
| 其他非 2xx | 读取最多 2048 字节响应体，抛 `StreamableHttpError`（带 `statusCode` / `responseBody` / `retryAfterMs`） |
| `text/event-stream` | 逐事件解析，收到目标 `id` 的响应后结束本次 `send` |
| `application/json` | 读取完整响应体（上限 8MB），按单条或批量派发 |
| 204 / 205 / 无内容 | 有 `id` 的请求视为协议错误；通知类直接结束 |

### 3.3 取消

`callTool(..., { signal })` 触发 `AbortSignal` 后：

1. SDK 发送 `notifications/cancelled`（`params.requestId` 指向被取消请求）；
2. 传输层先 `postOnce` 转发取消通知（失败只记 debug 日志）；
3. 再 `controller.abort()` + `request.destroy()`，真正销毁底层 socket。

服务端是否立即停止执行取决于工具实现；客户端侧的资源一定会释放。

### 3.4 关闭（`close`）

顺序固定，且幂等（重复调用直接返回）：

1. 标记 `closed`，清除重连定时器与 GET 流空闲定时器；
2. `lifecycle.abort()`，中断并销毁所有在途 POST；
3. 销毁独立 GET 流；
4. 若存在会话 ID，尽力发送 `DELETE /mcp`（超时 2 秒，绕过传输级取消信号）；
5. 销毁 `http.Agent` / `https.Agent`（即连接池）；
6. 触发 `onclose`（仅一次）。

## 4. API 示例

### 4.1 推荐用法：`connectMcpServer`

```ts
import { connectMcpServer } from './mcp/connect.js';

const connection = await connectMcpServer('http://localhost:8083/mcp', {
  name: 'my-agent',
  version: '1.0.0',
  transport: {
    requestTimeoutMs: 60_000,
    connectTimeoutMs: 10_000,
    maxRetries: 2,
    highWaterMark: 256,
    keepAliveMaxSockets: 8,
  },
});

const tools = await connection.listTools();
const products = await connection.callTool('getProducts', {});
console.log(connection.sessionId);

await connection.close();
```

### 4.2 单次超时与取消

```ts
const controller = new AbortController();
const timer = setTimeout(() => controller.abort(), 10_000);

try {
  const result = await connection.callTool(
    'purchase',
    { customerName: '张三', items: [{ productId: 1, quantity: 1 }] },
    { signal: controller.signal, timeoutMs: 30_000 },
  );
  console.log(result);
} finally {
  clearTimeout(timer);
}
```

### 4.3 直接使用传输层（自定义鉴权头等场景）

```ts
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHttpTransport } from './mcp/streamable-http-transport.js';

const transport = new StreamableHttpTransport({
  url: new URL('https://api.example.com/mcp'),
  headers: { Authorization: 'Bearer <token>' },
  retryJitterRatio: 0, // 需要确定性重试间隔时设为 0
});

const client = new Client({ name: 'raw-client', version: '1.0.0' });
await client.connect(transport);

const { tools } = await client.listTools();
await client.close();
```

### 4.4 单独使用 SSE 解析器（自定义流处理）

```ts
import { SseParser } from './mcp/streamable-http-transport.js';

const parser = new SseParser(4 * 1024 * 1024);
for (const event of parser.feed(chunk)) {
  // event: { event, data, id?, retry? }
}
for (const event of parser.flush()) {
  // 流结束时处理未以空行结尾的最后一个事件
}
```

## 5. 参数表

### 5.1 环境变量（经 `config.ts` 注入传输层）

| 变量 | 默认值 | 合法范围 | 映射字段 |
| --- | --- | --- | --- |
| `MCP_SERVER_URL` | `http://localhost:8083/mcp` | http/https URL | `url` |
| `MCP_REQUEST_TIMEOUT_MS` | `60000` | 1000 ~ 600000 | `requestTimeoutMs` |
| `MCP_CONNECT_TIMEOUT_MS` | `10000` | 500 ~ 60000 | `connectTimeoutMs` |
| `MCP_MAX_RETRIES` | `2` | 0 ~ 10 | `maxRetries` |
| `MCP_RETRY_BASE_DELAY_MS` | `500` | 50 ~ 10000 | `retryBaseDelayMs` |
| `MCP_MAX_EVENT_BYTES` | `4194304` | 1024 ~ 16777216 | `maxEventBytes` |
| `MCP_HIGH_WATER_MARK` | `256` | 1 ~ 10000 | `highWaterMark` |
| `MCP_KEEP_ALIVE_MAX_SOCKETS` | `8` | 1 ~ 128 | `keepAliveMaxSockets` |

非法或越界值统一回退默认值，不会阻断客户端启动。`retryMaxDelayMs`、`retryPostRequests`、`streamIdleTimeoutMs`、`headers` 等字段没有对应环境变量，只能通过 `ConnectOptions.transport` 直接传入（见 5.2）。

### 5.2 `StreamableHttpTransportOptions`

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `url` | 必填 | MCP 端点地址 |
| `requestTimeoutMs` | `60000` | 单次 POST 超时（含等待 SSE 响应） |
| `connectTimeoutMs` | `10000` | 建连超时，仅覆盖"发出请求到收到响应头"，不影响已建立的 SSE 长连接 |
| `maxRetries` | `2` | 仅 `initialize` 与 GET 流使用 |
| `retryBaseDelayMs` | `500` | 指数退避基础值；服务端 `retry:` 事件会把它更新为 `max(50, retry)` |
| `retryMaxDelayMs` | `10000` | 退避上限，同时限制 `Retry-After` 的最大等待 |
| `retryPostRequests` | `false` | 是否允许非 `initialize` 的 POST 重试（非幂等工具勿开） |
| `maxEventBytes` | `4MB` | 单个 SSE 事件上限，超出抛 `SseParseError` |
| `maxResponseBytes` | `8MB` | 非流式 JSON 响应体上限 |
| `highWaterMark` | `256` | 背压队列高水位 |
| `streamIdleTimeoutMs` | `0` | GET 流空闲超时，`0` 关闭；开启后超时会主动销毁并重连 |
| `keepAliveMaxSockets` | `8` | keep-alive 连接池最大连接数 |
| `keepAliveMaxFreeSockets` | `4` | keep-alive 空闲连接数 |
| `headers` | `{}` | 额外请求头（如 `Authorization`），会与默认头合并 |
| `retryJitterRatio` | `0.2` | 退避抖动比例（0 ~ 1），设 0 获得确定性间隔 |
| `random` | `Math.random` | 随机数注入，便于测试 |
| `logger` | `silentLogger` | 日志器 |

Agent 默认使用 `keepAlive: true`、`maxSockets` / `maxFreeSockets` 如配置、`scheduling: 'lifo'`。

## 6. 核心机制

### 6.1 SSE 增量解析（`SseParser`）

| 能力 | 行为 |
| --- | --- |
| 任意 chunk 边界 | 内部维护 `buffer`，跨 chunk 的半行、半事件均能正确拼接 |
| 多字节字符 | 由 `res.setEncoding('utf8')` 的 StringDecoder 处理，UTF-8 被切断不会乱码 |
| 换行 | 支持 `\r\n`、`\n`、单独 `\r`；`\r\n` 不会被拆成两行 |
| 字段 | `data`（多行以 `\n` 拼接）、`event`（默认 `message`）、`id`、`retry`；未知字段忽略 |
| 注释 / 心跳 | 以 `:` 开头的行（如 `: keep-alive`）直接跳过 |
| 事件结束 | 仅空行触发派发；只有 `id/retry` 没有 `data` 的事件被丢弃 |
| 体积保护 | 缓冲区与事件内容累计超过 `maxEventBytes` 立即抛 `SseParseError` |
| 流结束 | `flush()` 处理最后一个未以空行结尾的事件 |

### 6.2 背压

1. 解析出的消息进入队列；
2. 队列长度达到 `highWaterMark` 时对来源流 `res.pause()`，形成 TCP 级反压；
3. 消费到低水位后对所有被暂停的来源 `resume()`（支持 POST 与 GET 多来源）；
4. 由单一 Promise 链串行消费（`drainChain`），`await onmessage()` 形成自然背压，保证顺序。

`flushQueue()` 可等待队列消费完毕（测试与关闭流程使用）。

### 6.3 连接复用

- 每个传输实例持有独立的 `http.Agent` 与 `https.Agent`；
- POST 响应被完整消费（必要时排空）后 socket 归还连接池；
- SSE 响应拿到目标响应后先等队列派发完，再给服务端最多 100ms 收尾窗口以归还连接，超时才销毁；
- 单元测试通过服务端观察到的 `remotePort` 一致来验证复用。

### 6.4 超时与重试矩阵

| 场景 | 行为 |
| --- | --- |
| 建连超时 | 抛 `StreamableHttpTimeoutError`（`连接超时（Nms）`） |
| 请求超时 | 抛 `StreamableHttpTimeoutError`（`MCP 请求超时（Nms）`） |
| `initialize` 网络错误 / 429 / 5xx | 指数退避 + 抖动重试，最多 `maxRetries` 次 |
| 业务调用 5xx | 默认不重试；`retryPostRequests: true` 时按同一策略重试 |
| 会话 404 | 抛 `SessionExpiredError`，清空 `sessionId`，不重试 |
| 请求超时后的重试 | 仅 `initialize` 允许（业务请求可能已在服务端执行） |

可重试的网络错误码：`ECONNRESET`、`ECONNREFUSED`、`ETIMEDOUT`、`EPIPE`、`EHOSTUNREACH`、`ENETUNREACH`。
可重试的 HTTP 状态码：`429`、`502`、`503`、`504`。

退避计算：优先使用 `Retry-After`（秒数或 HTTP 日期，需 ≤ `retryMaxDelayMs`）；否则 `min(retryMaxDelayMs, retryBaseDelayMs * 2^(attempt-1))`，再叠加 `±retryJitterRatio` 抖动，结果取整且不小于 0。

### 6.5 独立 GET 流与断线重连

| 服务端响应 | 客户端行为 |
| --- | --- |
| 2xx | 建立流，重置重连计数，开启空闲计时；逐事件更新 `lastEventId` |
| `405` | 视为不支持独立流，置 `standaloneDisabled`，降级为"仅 POST 响应"，不报错 |
| `404` | 上报 `SessionExpiredError` 并停止重连，由上层重建连接 |
| 其他非 2xx | 上报 `StreamableHttpError`；`429/502/503/504` 才安排重连 |
| 流关闭 | 按 `maxRetries` 与退避策略重连，重连请求携带 `Last-Event-ID` 续传 |

只监听 `close` 做清理与重连（`end` / 异常 / 销毁最终都会触发 `close`），避免重复重连。

## 7. 错误类型

| 类型 | 触发条件 | 关键字段 | 处理建议 |
| --- | --- | --- | --- |
| `StreamableHttpError` | 非 2xx、JSON 解析失败、协议异常、传输已关闭 | `statusCode?`、`responseBody?`（≤ 2KB）、`code?`、`retryAfterMs?` | 读 `statusCode` 与 `responseBody` 定位；4xx 多为配置/会话问题 |
| `StreamableHttpTimeoutError` | 建连或请求超时 | 继承上式 | 调大超时、检查服务端耗时与网络 |
| `SessionExpiredError` | 服务端返回 404（会话失效） | `statusCode = 404` | 重新 `connectMcpServer` |
| `SseParseError` | 事件超过 `maxEventBytes`、单条事件 JSON 非法 | — | 检查服务端输出；单条脏数据只上报不中断流 |
| `AbortError`（`name === 'AbortError'`） | 主动取消或传输关闭 | — | 属于预期控制流，用 `isAbortError()` 识别 |

辅助函数：`createAbortError(message?)`、`isAbortError(error)`、`parseRetryAfter(raw)`。

## 8. 测试覆盖

传输层与连接封装的专项测试位于根目录 `tests/`：

| 文件 | 用例数 | 覆盖点 |
| --- | --- | --- |
| `tests/unit/streamable-http-transport.test.ts` | 26 | SSE 分块（逐字符、CRLF、多行 data、flush、超限）、会话头捕获、JSON 与 SSE 双响应、脏事件容错、取消、超时、initialize 重试、业务不重试、会话失效、背压顺序、连接复用、自定义头、204 协议错误、重复 close 幂等、GET 流重连、DELETE |
| `tests/unit/mcp-connect.test.ts` | 4 | 握手 + listTools + callTool 正常链路、非法 URL、非 http/https、服务不可达时释放资源 |

```bash
# 仓库根目录
npm run test:unit
npm run test:coverage
```

## 9. 设计取舍

1. **为什么自研传输层**：需要请求级取消、背压、可注入的退避与随机数、可断言的连接复用，SDK 传输层未暴露这些能力；
2. **为什么保留 SDK `Client`**：initialize 握手、JSON-RPC id 匹配、通知与取消语义已成熟，重复实现收益低；
3. **为什么默认不重试工具调用**：`purchase` 非幂等，网络超时后自动重试可能造成重复下单；
4. **为什么用 Promise 链消费队列**：顺序有保证，且 `await` 消费者天然形成背压，无需额外队列库；
5. **为什么显式设置 `Content-Length`**：避免部分反向代理/网关对 chunked 请求体的兼容问题。

## 10. FAQ

**Q1：启动报 `连接 MCP 服务失败 ... ECONNREFUSED`**
服务端未启动或地址/端口不对。先 `curl http://localhost:8083/health` 确认，再核对 `MCP_SERVER_URL` 是否指向 `/mcp`。

**Q2：服务端返回 `406`**
请求缺少 `Accept: application/json, text/event-stream`。本传输层已默认携带，自定义 HTTP 客户端需手动补齐。

**Q3：出现 `SessionExpiredError`**
会话被服务端空闲回收或已 `DELETE`。重新 `connectMcpServer` 即可；也可调大服务端 `MCP_SESSION_IDLE_TIMEOUT`。

**Q4：工具调用偶发超时**
先看服务端日志中的工具耗时；适当增大 `MCP_REQUEST_TIMEOUT_MS`；使用反向代理时关闭响应缓冲并放宽 `proxy_read_timeout`。

**Q5：收不到服务端主动通知**
若服务端对 `GET /mcp` 返回 `405`，传输层会降级为"仅 POST 响应"（合规行为）。需要推送时确认服务端支持 GET 流。

**Q6：取消后服务端仍在执行**
客户端会发送 `notifications/cancelled` 并立刻断开 HTTP 连接，但服务端是否停止取决于工具实现；下单类操作建议在服务端做幂等。

**Q7：连接数偏高 / 没有复用**
确认响应被完整读取（SSE 响应会等待队列派发完成后再收尾）；长耗时 SSE 流会独占一个 socket 属正常；可用 `keepAliveMaxSockets` 调整上限。

**Q8：为什么业务请求失败一次后没有自动重试**
默认 `retryPostRequests: false`，防止重复下单。确认幂等后可显式开启。

**Q9：SSE 事件过大报 `SSE 事件超过上限`**
默认单事件上限 4MB。确认服务端未把超大结果塞进单个事件；必要时调整 `MCP_MAX_EVENT_BYTES`，但应优先排查数据量是否异常。
