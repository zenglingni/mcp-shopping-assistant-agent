# 真实链路验证记录

> 执行时间：2026-12-20
> 执行环境：macOS、Node.js v22.23.2
> 模型配置：`DEEPSEEK_MODEL=deepseek-chat`，`DEEPSEEK_BASE_URL=https://api.deepseek.com`
> 服务端：`mcp-shopping-assistant-server`（SDK 1.32.3，端点 `/mcp`）
> 客户端：`mcp-shopping-assistant-client`（自研 `StreamableHttpTransport` + SDK `Client`）
> 记录性质：本文是**真实接口与真实进程**的执行结果，与 [正式测试报告](test-report.md) 中的离线自动化测试互为补充。
> 文中结果均为当次执行的实际输出；未执行的项目在[第 8 节](#8-本次未覆盖的范围)显式列出，不视为已验证。

## 1. 验证项总览

| 编号 | 验证项 | 方式 | 结果 |
| --- | --- | --- | --- |
| V1 | DeepSeek 连通性 | `npm run smoke:live` | 通过 |
| V2 | 全链路下单（真实模型） | `POST /api/chat` | 通过 |
| V3 | 库存不足异常场景 | `POST /api/chat` | 通过（无副作用） |
| V4 | 流式接口 | `POST /api/chat_sse` | 通过 |
| V5 | Streamable HTTP 协议 | `curl` 原始报文 | 通过 |
| V6 | 客户端与前端静态资源 | Web 客户端 + 浏览器访问 | 通过 |

## 2. V1 连通性冒烟

命令（仓库根目录执行，读取 `mcp-shopping-assistant-client/.env`）：

```bash
npm run smoke:live
```

| 项目 | 实际结果 |
| --- | --- |
| HTTP 状态 | 200 |
| 耗时 | 521ms |
| 请求模型 | `deepseek-chat` |
| 响应 `model` 字段 | `deepseek-flash`（DeepSeek 服务端路由别名，非配置错误） |
| 回复内容 | `可用` |
| Token 用量 | prompt 9 / completion 1 / total 10 |

结论：API Key 有效、额度正常、`deepseek-chat` 可调用；脚本输出的 Key 为脱敏形式（仅前 6 位）。

## 3. V2 全链路下单

请求：

```bash
curl -X POST http://localhost:3000/api/chat \
  -H 'Content-Type: application/json' \
  -d '{"message":"帮我下单：买 1 个商品 3，客户叫张三，下单后告诉我订单号和金额","history":[]}'
```

| 项目 | 实际结果 |
| --- | --- |
| HTTP 状态 | 200 |
| 端到端耗时 | 1.447s |
| 工具调用序列 | `getProducts` → `getInventory` → `purchase` |
| 回复摘要 | 订单号 1、客户张三、便携式移动电源 ×1、金额 299.00 元 |
| 订单落库 | `[{id:1, customerName:"张三", items:[{productId:3, quantity:1}], totalAmount:299}]` |
| 库存变化 | 商品 3：200 → 199 |

结论：真实模型完成了**多轮工具调用**（本项目重点修复项），订单与库存数据一致。

## 4. V3 库存不足异常场景

请求：

```bash
curl -X POST http://localhost:3000/api/chat \
  -H 'Content-Type: application/json' \
  -d '{"message":"帮我买 999 个商品 2，客户李四","history":[]}'
```

| 项目 | 实际结果 |
| --- | --- |
| HTTP 状态 | 200 |
| 耗时 | 1.215s |
| 工具调用 | `getProducts`、`getInventory`（模型识别库存仅 5 件后主动拒绝下单，未调用 `purchase`） |
| 回复摘要 | 明确说明库存不足（需 999、可用 5），并给出"调整为 5 个以内"等建议 |
| 副作用 | 无：订单总数仍为 1，商品 2 库存仍为 5 |

结论：库存不足场景下模型行为正确，业务数据零副作用。

## 5. V4 流式接口

请求：

```bash
curl -N -X POST http://localhost:3000/api/chat_sse \
  -H 'Content-Type: application/json' \
  -d '{"message":"商品1多少钱？","history":[]}'
```

| 项目 | 实际结果 |
| --- | --- |
| 事件类型 | `stream_start`、`thinking_update`、`tool_call_request`、`tool_call_result`、`text_delta`、`stream_end` |
| 事件顺序 | 以 `stream_start` 开始、`stream_end` 结束，符合前端契约 |
| 聚合文本 | 商品 1 为「华为智能手表」，价格 1299.00 元…… |
| 事实准确性 | 价格与种子数据一致，未编造 |

结论：NDJSON 流式链路、工具事件回传与最终文案均正常。

## 6. V5 Streamable HTTP 协议验证（SSE → Streamable HTTP 重构后）

使用原始 HTTP 报文（不经过 SDK 客户端）逐条验证，关键请求头：

```text
Content-Type: application/json
Accept: application/json, text/event-stream
Mcp-Session-Id: <initialize 响应头中的会话 ID>
```

| 步骤 | 请求 | 实际结果 |
| --- | --- | --- |
| 健康检查 | `GET /health` | 200，返回 `transport=streamable-http`、`endpoint=/mcp` 与 `sessions` 字段 |
| 初始化 | `POST /mcp` + `initialize` | 200，响应头返回 `Mcp-Session-Id`，SSE 事件包含协议版本与服务信息 |
| 握手通知 | `POST /mcp` + `notifications/initialized` | 202 Accepted |
| 工具列表 | `POST /mcp` + `tools/list` | 返回 4 个工具：`getProducts` / `getInventory` / `getOrders` / `purchase` |
| 下单 | `POST /mcp` + `tools/call purchase` | 订单 `id=1`、金额 `598`（商品 3 × 2） |
| 查询订单 | `POST /mcp` + `tools/call getOrders` | 返回上述订单，数据一致 |
| 结束会话 | `DELETE /mcp` | 200；随后使用同一会话调用返回 404 |

结论：会话生命周期（initialize → 调用 → DELETE）与业务数据（订单、库存）一致，原始协议链路可用。

## 7. V6 客户端与前端

| 项目 | 实际结果 |
| --- | --- |
| Web 客户端启动 | 正常监听 `http://localhost:3000` |
| `GET /api/tools` | 200，通过 Streamable HTTP 获取 4 个工具 |
| `GET /` | 200，返回页面 |
| `GET /styles.css` | 200，返回新主题样式 |
| 前端视觉 | 页头为紫→蓝→青渐变，背景为粉/青/紫三色光晕，右侧工具面板加载出 4 项 |
| MCP 会话 | `/health` 显示 `sessions=1`（Web 客户端保持的会话） |

结论：服务端与客户端已完成从 SSE 到 Streamable HTTP 的协议迁移，原始协议与 SDK 客户端两条链路均可用。
流式分块、背压、取消、超时重试、连接复用与断线重连的行为由离线用例覆盖，见
`tests/unit/streamable-http-transport.test.ts`（26 条）。

## 8. 本次未覆盖的范围

以下内容**未在本次真实链路验证中执行**，不应引用本文作为其证据：

| 项目 | 说明 |
| --- | --- |
| 真实模型下的性能与并发 | 未对真实 DeepSeek 做压测；性能数据来自 `tests/performance` 的离线用例 |
| 多实例部署 / 会话粘性 | 未验证多副本共享会话；当前实现为进程内会话 |
| 浏览器自动化交互 | 仅手动观察页面与静态资源，无 Playwright 等自动化 UI 测试 |
| 旧 SSE 端点 | `/sse` 与 `/messages` 已下线（集成测试断言返回 404），未做真实迁移对比 |
| 公网 HTTPS / 反向代理 | 未在反向代理与 TLS 环境下验证 SSE 缓冲与超时配置 |
| 鉴权与限流 | 服务端未实现身份认证，本次验证不涉及 |

## 9. 结论

1. DeepSeek `deepseek-chat` 接入生效，真实请求可用（V1）；
2. 多轮工具调用、订单落库、库存扣减与流式事件在真实模型下均正确（V2、V4）；
3. 异常输入（超量购买）不产生副作用（V3）；
4. Streamable HTTP 会话的建立、调用、终止与业务数据一致性符合预期（V5、V6）；
5. 当次执行中观察到服务端与客户端在收到 `SIGTERM` 时能正常完成优雅关闭。

## 10. 复现方式

```bash
# 前置：安装依赖并配置两个 .env（客户端需填 DEEPSEEK_API_KEY）
npm run install:all

# V1：连通性
npm run smoke:live

# V2 ~ V4、V6：两个终端分别启动
npm run dev:server
npm run dev:client
# 浏览器打开 http://localhost:3000，或用第 3 ~ 5 节的 curl 调用

# V5：按 mcp-shopping-assistant-server/README.md 的 curl 序列执行
```

## 11. 证据与相关文档

| 证据 | 位置 |
| --- | --- |
| 离线自动化测试结果（278 条） | `reports/test-results.json`、[正式测试报告](test-report.md) |
| 覆盖率明细 | `coverage/coverage-summary.json`、`coverage/lcov-report/index.html` |
| 服务端协议细节与状态码 | [服务端 README](../mcp-shopping-assistant-server/README.md) |
| 客户端传输层机制 | [客户端 Streamable HTTP 模块说明](streamable-http-client.md) |
| 测试策略与断言矩阵 | [测试设计文档](test-design.md) |
