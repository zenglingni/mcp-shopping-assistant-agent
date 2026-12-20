# mcp-shopping-assistant-server

智能商城 **MCP 服务端**：以 Express + `@modelcontextprotocol/sdk` 1.32.3 实现 Streamable HTTP 单端点 `/mcp`，向客户端暴露商品、库存、订单与购买四个工具。

- 传输：MCP Streamable HTTP（`POST` / `GET` / `DELETE` 同一端点），有状态会话，`Mcp-Session-Id` 会话头；
- 默认端口 `8083`，默认端点 `/mcp`，健康检查 `GET /health`；
- 数据：商品/库存/订单全部在进程内存中（无持久化）。

仓库整体说明见[根 README](../README.md)，测试设计与用例矩阵见[测试设计文档](../docs/test-design.md)。

## 1. 目录与模块职责

```text
src/
├── app.ts                         # createApp（可注入，不监听）/ startServer（监听 + 优雅关闭）
├── config.ts                      # 环境变量解析与校验（非法值安全回退）
├── logger.ts                      # 分级日志（debug/info/warn/error/silent）
├── mcp-server-tools.ts            # createMcpServer：注册 4 个工具与 zod 参数 Schema
├── mcp/session-manager.ts         # 会话生命周期、请求分流、空闲回收、并发上限、错误体
├── services/inventory-service.ts  # ShoppingService：商品/库存/订单领域逻辑与 Seed 数据
├── types/index.ts                 # 领域类型（纯类型，无运行时代码）
└── index.ts                       # 进程入口：startServer() + 启动失败退出码 1
```

| 模块 | 关键导出 | 说明 |
| --- | --- | --- |
| `app.ts` | `createApp(deps)` / `startServer(options)` | 装配 Express、CORS、安全头、路由与全局错误处理；`createApp` 不监听端口，供测试直接驱动 |
| `config.ts` | `loadServerConfig(env)` / `serverConfig` | 纯函数解析器（`parsePort`、`parseAllowedOrigins` 等）均可单测 |
| `mcp/session-manager.ts` | `McpSessionManager` / `respondJsonRpcError` / `isInitializeBody` | 每个会话独立 `StreamableHTTPServerTransport` + 独立 `McpServer` |
| `mcp-server-tools.ts` | `createMcpServer(service, serverInfo)` / `server` | `server` 单例仅供脚本/单连接场景，HTTP 服务端按会话创建 |
| `services/inventory-service.ts` | `ShoppingService` / `ShoppingError` / `shoppingService` | 可注入种子数据、支持 `reset()` |

## 2. 运行

```bash
# 在服务端目录
npm install
npm run dev        # 开发模式：tsx watch src/app.ts
npm run build      # 编译到 dist/
npm start          # 生产模式：node dist/index.js
npm run typecheck  # tsc --noEmit
npm run inspect    # npx @modelcontextprotocol/inspector（手动调试用）
```

启动成功输出（端口以实际配置为准）：

```text
智能商城 MCP 服务器已启动: http://localhost:8083
- MCP 端点（Streamable HTTP）: /mcp
- 健康检查端点: /health
- 传输模式: SSE 流响应
```

`MCP_JSON_RESPONSE=true` 时最后一行变为 `- 传输模式: JSON 响应`。`SIGTERM` / `SIGINT` 会先回收全部会话再关闭监听（幂等）。

## 3. 配置

```bash
cp .env.example .env
```

| 变量 | 默认值 | 合法范围 | 作用 |
| --- | --- | --- | --- |
| `PORT` | `8083` | 1 ~ 65535 | HTTP 监听端口 |
| `ALLOWED_ORIGINS` | 未设置时为 `*` | `*` 或逗号分隔来源列表 | CORS 白名单，同时用于 `/mcp` 的 Origin 强校验 |
| `LOG_LEVEL` | `info` | `debug`/`info`/`warn`/`error`/`silent` | 日志级别 |
| `MCP_ENDPOINT` | `/mcp` | 以 `/` 开头、不含空白 | MCP 端点路径；结尾多余的 `/` 会被去掉 |
| `SSE_KEEPALIVE_INTERVAL` | `15000` | 0 ~ 300000 | SSE 流保活间隔（毫秒），`0` 关闭；兼容旧名 `HEARTBEAT_INTERVAL` |
| `MCP_SESSION_IDLE_TIMEOUT` | `1800000` | 10000 ~ 86400000 | 会话空闲超时（毫秒） |
| `MCP_MAX_SESSIONS` | `100` | 1 ~ 10000 | 最大并发会话数 |
| `MCP_JSON_RESPONSE` | `false` | `true/false`（兼容 `1/0`、`yes/no`、`on/off`，大小写不敏感） | `true` 用 JSON 响应，`false` 用 SSE 流 |
| `MAX_MESSAGE_BYTES` | `1048576` | 1024 ~ 10485760 | 单条 MCP 报文上限 |
| `MCP_SERVER_NAME` | `mcp-shopping-assistant-server` | 非空字符串 | MCP 服务名（`/health` 与 initialize 响应） |
| `MCP_SERVER_VERSION` | `1.0.0` | 非空字符串 | MCP 服务版本 |

`.env.example` 中 `ALLOWED_ORIGINS=http://localhost:3000`；若删除该行（不设置），则默认放行全部来源。所有非法值都会回退默认值，服务不会因脏配置启动失败。

## 4. 端点与协议

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/health` | 健康检查 |
| `POST` | `/mcp` | 发送 JSON-RPC 消息；首个请求必须是 `initialize` |
| `GET` | `/mcp` | 建立 SSE 流，接收服务端主动推送 |
| `DELETE` | `/mcp` | 客户端主动终止会话 |

### 4.1 `/health` 实测响应

```json
{
  "status": "ok",
  "version": "1.0.0",
  "name": "mcp-shopping-assistant-server",
  "uptime": 4.716707125,
  "timestamp": "2026-12-20T15:30:09.932Z",
  "connections": 0,
  "sessions": 0,
  "transport": "streamable-http",
  "endpoint": "/mcp"
}
```

`connections` 与 `sessions` 当前同值（前者为兼容既有监控保留）。

### 4.2 完整交互（curl，已实测）

```bash
# 1) initialize：响应头返回 Mcp-Session-Id，响应体为 SSE 事件
curl -i -X POST http://localhost:8083/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"1.0.0"}}}'

# 2) 完成握手：返回 202 Accepted（无响应体）
curl -i -X POST http://localhost:8083/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Mcp-Session-Id: <SESSION_ID>' \
  -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'

# 3) 工具列表
curl -s -X POST http://localhost:8083/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Mcp-Session-Id: <SESSION_ID>' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'

# 4) 下单
curl -s -X POST http://localhost:8083/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Mcp-Session-Id: <SESSION_ID>' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"purchase","arguments":{"customerName":"张三","items":[{"productId":1,"quantity":2}]}}}'

# 5) 结束会话
curl -i -X DELETE http://localhost:8083/mcp -H 'Mcp-Session-Id: <SESSION_ID>'
```

实测响应片段：

```text
# initialize 响应头（节选）
HTTP/1.1 200 OK
content-type: text/event-stream
mcp-session-id: 0cc7af00-2149-4701-b24c-e94922ab1c84
x-accel-buffering: no

# initialize 响应体
event: message
data: {"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{"listChanged":true}},"serverInfo":{"name":"mcp-shopping-assistant-server","version":"1.0.0"}},"jsonrpc":"2.0","id":1}

# purchase 结果（id=1、商品 1 单价 1299 × 2）
data: {"result":{"content":[{"type":"text","text":"{\"id\":1,\"customerName\":\"张三\",\"items\":[{\"productId\":1,\"quantity\":2}],\"totalAmount\":2598,\"orderDate\":\"2026-12-20T15:30:14.435Z\"}"}]},"jsonrpc":"2.0","id":3}
```

`DELETE` 返回 `200`，随后用同一会话 ID 请求返回 `404`。

### 4.3 会话分流规则

| 条件 | 结果 |
| --- | --- |
| 请求头带 `Mcp-Session-Id` 且会话存在 | 刷新活跃时间，交给该会话的传输层处理 |
| 请求头带 `Mcp-Session-Id` 但会话不存在 | `404`，错误码 `-32001` |
| 无会话 + `POST` + `initialize` | 新建会话；若已达 `MCP_MAX_SESSIONS` 则 `503` |
| 无会话 + `POST` + 非 `initialize` | `400`，错误码 `-32600` |
| 无会话 + `GET` / `DELETE` | `400`，错误码 `-32000` |

会话建立时由 `randomUUID()` 生成 ID，并登记到会话表；`DELETE`、连接关闭、空闲回收、服务关闭都会释放对应的 `McpServer` 与传输层（释放逻辑幂等）。空闲清扫定时器间隔为 `min(60s, max(1s, 空闲超时/2))`，且调用 `unref()` 以免挂住测试进程。

## 5. 工具

| 工具 | 参数 | 行为 |
| --- | --- | --- |
| `getProducts` | 无 | 返回全部商品（`id` / `name` / `price` / `description`），深拷贝 |
| `getInventory` | 无 | 返回 `productId` / `quantity`，并附 `product` 详情 |
| `getOrders` | 无 | 返回订单，按下单时间倒序（同一时间按订单号倒序） |
| `purchase` | `customerName`、`items[{ productId, quantity }]` | 校验 → 扣减库存 → 生成订单 |

`purchase` 的协议层 Schema（由 zod 生成，实测 `tools/list` 输出节选）：

| 字段 | 约束 |
| --- | --- |
| `customerName` | `string`，`minLength: 1`，`maxLength: 50` |
| `items` | `array`，`minItems: 1`，`maxItems: 20` |
| `items[].productId` | `integer`，`exclusiveMinimum: 0` |
| `items[].quantity` | `integer`，`exclusiveMinimum: 0` |
| 其他 | `required: ["items","customerName"]`，`additionalProperties: false` |

返回结构：

- 成功：`{ "content": [{ "type": "text", "text": "<业务 JSON>" }] }`；
- 业务失败：`{ "content": [...], "isError": true }`，`text` 为 `{"error":"库存不足. 可用: 5"}` 这类结构化文案（不返回堆栈）。

领域约束与错误码：

| 错误码 | 触发条件 |
| --- | --- |
| `INVALID_REQUEST` | 客户名非字符串/空白/超 50 字符；明细非数组、空数组、超过 20 条；`productId` / `quantity` 非正整数 |
| `PRODUCT_NOT_FOUND` | 商品或库存记录不存在 |
| `INSUFFICIENT_STOCK` | 聚合后数量超过可用库存 |

业务规则：同一商品在 `items` 中多次出现时先按 `productId` 聚合数量再校验，且所有校验通过后才统一扣减（失败时库存与订单均无变化）；订单号使用独立自增序列；查询与下单返回值均为深拷贝。

## 6. 状态码与错误体

所有错误统一为 JSON-RPC 2.0 结构：`{ "jsonrpc": "2.0", "error": { "code": <code>, "message": "<文案>" }, "id": null }`。

| HTTP | `code` | 场景 |
| --- | --- | --- |
| `202` | — | 通知类消息已接收 |
| `400` | `-32700` | 请求体不是合法 JSON |
| `400` | `-32600` | 无会话且首个请求不是 `initialize` |
| `400` | `-32000` | 缺少 `Mcp-Session-Id`、不支持的 `MCP-Protocol-Version` |
| `403` | `-32000` | Origin 不在白名单（实测文案 `来源不被允许`） |
| `404` | `-32001` | 会话不存在或已过期 |
| `404` | — | 路径不存在，返回 `{ "error": "接口不存在", "path": "..." }` |
| `406` | `-32000` | `Accept` 未同时声明 `application/json` 与 `text/event-stream`（由 SDK 传输层判定） |
| `413` | `-32000` | 请求体超过 `MAX_MESSAGE_BYTES` |
| `500` | `-32603` | 服务内部错误 |
| `503` | `-32000` | 活跃会话数达到 `MCP_MAX_SESSIONS` |

错误体示例（实测）：

```json
{"jsonrpc":"2.0","error":{"code":-32700,"message":"请求体不是合法 JSON"},"id":null}
{"jsonrpc":"2.0","error":{"code":-32000,"message":"来源不被允许"},"id":null}
```

## 7. 安全设计

- 隐藏 `x-powered-by`，统一追加 `X-Content-Type-Options: nosniff` 与 `Referrer-Policy: no-referrer`；
- CORS 允许方法 `GET/POST/DELETE/OPTIONS`，允许头包含 `Content-Type`、`Authorization`、`Mcp-Session-Id`、`MCP-Protocol-Version`、`Last-Event-ID`，并暴露 `Mcp-Session-Id`；
- `/mcp` 三层中间件顺序：Origin 校验 → 体积受限的 JSON 解析 → 会话处理；
- 非浏览器客户端无 `Origin` 时放行（与 MCP 官方实现一致），`ALLOWED_ORIGINS='*'` 时全部放行；
- 请求体超限映射为 `413`，JSON 语法错误映射为 `-32700`，其余异常映射为 `500` 且不泄露堆栈；
- 未实现身份认证与限流，公网部署需在网关侧补充。

## 8. 测试

测试统一在仓库根目录执行（覆盖服务端与客户端）：

```bash
cd ..
npm run test:unit          # 覆盖配置解析、日志、领域服务（含超卖/负数/深拷贝回归）
npm run test:integration   # MCP 工具接口、Streamable HTTP 协议一致性、HTTP 边界
npm run test:security      # 超卖、负数购买、协议层参数拦截、信息泄露
npm run test:coverage      # 全量 + 覆盖率门禁
npm run quality:gate       # 一键门禁（CI 同款）
```

与本服务端直接相关的用例文件：

| 文件 | 用例数 | 重点 |
| --- | --- | --- |
| `tests/unit/config.server.test.ts` | 34 | 端口/来源/数值/布尔/端点解析与回退、旧变量兼容 |
| `tests/unit/inventory-service.test.ts` | 35 | 查询深拷贝、聚合防超卖、事务性、边界值、`reset()` |
| `tests/integration/mcp-tools.test.ts` | 11 | 工具 Schema、正向流程、`isError` 语义、zod 拦截 |
| `tests/integration/streamable-http-protocol.test.ts` | 14 | 会话生命周期、406/400/404/503、JSON 响应模式 |
| `tests/integration/server-http.test.ts` | 13 | `/health`、旧端点下线、CORS、Origin 403、413、多会话隔离 |
| `tests/security/security.test.ts` | 15 | 超卖、退款攻击、协议层非法参数、信息泄露 |

## 9. 从 SSE 迁移

| 旧版（SSE） | 当前（Streamable HTTP） |
| --- | --- |
| `GET /sse` 建立长连接 | `POST /mcp` 发送 `initialize` |
| `POST /messages?sessionId=<ID>` | `POST /mcp` + 请求头 `Mcp-Session-Id` |
| `sessionId` 查询参数 | `Mcp-Session-Id` 请求/响应头 |
| 仅 SSE 响应 | 默认 SSE，`MCP_JSON_RESPONSE=true` 时 JSON |
| `HEARTBEAT_INTERVAL` | 语义变为 SSE 保活间隔，新名 `SSE_KEEPALIVE_INTERVAL`（旧名仍兼容） |

旧 `/sse` 与 `/messages` 路由已不存在，访问会命中统一 404。

## 10. 排查

| 现象 | 排查方向 |
| --- | --- |
| 启动即退出并打印 `服务启动失败` | 端口被占用（`PORT` 冲突）或 `.env` 无法读取；错误会带原始异常 |
| `initialize` 返回 `406` | 请求头缺少 `text/event-stream` |
| 后续请求返回 `404` / `-32001` | 会话已空闲回收或已 `DELETE`，需重新 `initialize` |
| 返回 `503` | 活跃会话达到 `MCP_MAX_SESSIONS`，用 `/health` 的 `sessions` 确认是否泄漏 |
| 返回 `403` | 请求携带了非白名单 `Origin`，检查 `ALLOWED_ORIGINS` |
| 长耗时工具调用被代理断开 | 增大 `SSE_KEEPALIVE_INTERVAL`，并在代理侧关闭缓冲、放宽读超时 |
| 想临时用 JSON 排查网关 | 设置 `MCP_JSON_RESPONSE=true` |
