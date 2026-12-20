# 测试设计文档

> 适用范围：`mcp-shopping-assistant-server`（MCP Streamable HTTP 服务端）与 `mcp-shopping-assistant-client`（DeepSeek 客户端）
> 测试底座：Vitest 3 + `@vitest/coverage-v8` + supertest，配置见根目录 `vitest.config.ts`
> 用例规模：278 条（unit 189 / integration 62 / e2e 5 / security 15 / performance 7）
> 当前结果：278 通过、0 失败；覆盖率 行/语句 93.28%、分支约 86.4%、函数 93.25%

## 1. 测试目标

1. 验证"用户提问 → 模型决策 → MCP 工具调用 → 数据写入内存 → 最终回答"的全链路可用；
2. 用确定性用例覆盖资金相关规则（库存扣减、订单金额、订单号），防止超卖、负数购买等缺陷回归；
3. 对 MCP 协议交互（initialize、tools/list、tools/call、会话生命周期、参数 Schema）建立回归防线；
4. 对安全边界（输入校验、越权、注入、原型污染、信息泄露）建立专项用例；
5. 建立可执行门禁：用例 0 失败 + 行/语句 ≥ 90% + 分支/函数 ≥ 85%；
6. 在 CI 与本地 pre-commit 两个环节自动执行，不达标即阻断合并。

## 2. 范围与边界

| 范围 | 是否覆盖 | 说明 |
| --- | --- | --- |
| 服务端领域逻辑（商品/库存/订单） | 覆盖 | 单元 + 集成 + 安全 |
| 服务端 HTTP 与 MCP 端点 | 覆盖 | 真实端口 + SDK 客户端 + 原始 JSON-RPC 报文 |
| 客户端配置加载（DeepSeek / MCP / LLM） | 覆盖 | 单元 |
| DeepSeek 流式协议解析 | 覆盖 | 单元（跨 chunk、分片合并、脏数据） |
| Agent 工具调用编排 | 覆盖 | 单元 + E2E + 性能 |
| Web 客户端 API | 覆盖 | 集成（supertest）+ 安全 |
| 客户端 Streamable HTTP 传输层 | 覆盖 | 单元（真实本地 HTTP 服务） |
| 真实 DeepSeek 网络调用 | 手动 | `npm run smoke:live`，默认不进 CI（密钥与额度） |
| 数据库/持久化 | 不在范围 | 当前为内存实现 |
| 历史副本 `mcp-client` / `mcp-sse-server` | 不在范围 | 未纳入测试与覆盖率统计 |
| 浏览器 UI 渲染与交互 | 不在范围 | 前端静态资源仅做可访问性冒烟 |
| 多实例部署与会话粘性 | 不在范围 | 属部署设计议题 |

## 3. 分层策略

| 测试层 | 目录 | 文件数 | 用例数 | 依赖 |
| --- | --- | --- | --- | --- |
| 单元 | `tests/unit` | 9 | 189 | 无端口、无外部网络；必要时启动随机端口的本地桩服务 |
| 集成 | `tests/integration` | 4 | 62 | 真实 Express 端口（`port: 0`）与真实 MCP 客户端 |
| 端到端 | `tests/e2e` | 1 | 5 | 真实 HTTP 栈 + Mock DeepSeek + 真实 MCP 服务端 |
| 安全 | `tests/security` | 1 | 15 | 领域服务 + InMemory MCP + supertest |
| 性能 | `tests/performance` | 1 | 7 | InMemory MCP、真实端口 `/health`、Agent 编排 |

分层原则：

1. 越靠下越稳定：单元测试不依赖端口、网络、时钟，可高频执行；
2. 越靠上越真实：E2E 使用真实 HTTP 与真实 Streamable HTTP 链路，只替换外部大模型；
3. 同一缺陷只在最合适的一层做主断言，避免重复用例抬高维护成本。

单元测试文件与用例数：

| 文件 | 用例数 | 被测对象 |
| --- | --- | --- |
| `tests/unit/inventory-service.test.ts` | 35 | 商品/库存/订单领域逻辑 |
| `tests/unit/config.server.test.ts` | 34 | 服务端配置解析与回退 |
| `tests/unit/streamable-http-transport.test.ts` | 26 | 客户端传输层与 `SseParser` |
| `tests/unit/deepseek-client.test.ts` | 23 | DeepSeek 流式客户端 |
| `tests/unit/utils.test.ts` | 19 | 结果格式化、工具转换、参数解析、工具名校验 |
| `tests/unit/config.client.test.ts` | 18 | 客户端配置解析与回退 |
| `tests/unit/agent.test.ts` | 17 | Agent 编排与历史清洗 |
| `tests/unit/logger.test.ts` | 13 | 分级日志与级别解析 |
| `tests/unit/mcp-connect.test.ts` | 4 | `connectMcpServer` 正常与异常分支 |

集成测试文件与用例数：

| 文件 | 用例数 | 被测对象 |
| --- | --- | --- |
| `tests/integration/web-api.test.ts` | 24 | Web API 路由、流式事件、静态资源与安全头 |
| `tests/integration/streamable-http-protocol.test.ts` | 14 | Streamable HTTP 协议一致性与边界 |
| `tests/integration/server-http.test.ts` | 13 | `/health`、旧端点、CORS、Origin、体积、多会话隔离 |
| `tests/integration/mcp-tools.test.ts` | 11 | 四个 MCP 工具与 zod 参数校验 |

## 4. 用例设计方法

每个功能点按"正向 / 边界 / 异常"三类场景设计：

| 功能 | 正向 | 边界 | 异常 |
| --- | --- | --- | --- |
| 查询商品/库存 | 返回列表并附带商品详情 | 库存找不到商品（`product` 为 `undefined`） | 服务层异常 |
| 下单 | 扣减库存、金额正确、订单号自增 | 数量恰好等于库存、20 条明细、客户名 50 字 | 未知商品、库存不足、负数/小数/字符串参数 |
| 重复商品 | 聚合成一条明细 | 聚合后恰好等于库存 | 聚合后超库存（超卖回归） |
| 部分失败 | — | — | 任一商品库存不足时其他商品也不扣减（事务性） |
| MCP 会话 | initialize → initialized → tools/list → tools/call → DELETE | 批量数组 initialize、JSON 响应模式 | 缺会话/未知会话、`Accept` 不符、超大报文、不支持的协议版本、会话上限 |
| DeepSeek 流式 | 正文聚合、工具调用合并 | 跨 chunk 半行、UTF-8 切断、无参工具空参数 | 非 2xx、空响应体、超时、取消、脏数据行 |
| Agent | 单轮问答、两轮工具 | 最大轮次、空历史、无工具 | 参数非法 JSON、工具抛错、`isError`、模型异常 |
| Web API | tools / call-tool / chat / chat_sse / 静态页 | 空历史、超长消息（4000 字） | 空消息、非法工具名、未注册工具、413 |

## 5. 断言矩阵

### 5.1 领域数据一致性

| 断言点 | 期望 |
| --- | --- |
| 下单成功 | 库存精确扣减；`totalAmount = Σ(price × quantity)`；订单号从 1 递增 |
| 下单失败 | 库存不变、订单不落库（事务性） |
| 重复商品 | 返回订单明细按 `productId` 升序聚合，数量为分项之和 |
| 返回值 | 全部为深拷贝，外部修改不影响内部状态 |
| 排序 | `getOrders` 按下单时间倒序，时间相同按订单号倒序 |
| `reset()` | 恢复构造时的种子数据并清空订单 |
| 错误类型 | 抛 `ShoppingError`，`code` 为 `INVALID_REQUEST` / `PRODUCT_NOT_FOUND` / `INSUFFICIENT_STOCK` |

### 5.2 MCP 协议

| 断言点 | 期望 |
| --- | --- |
| `initialize` | `200`，响应头含 `Mcp-Session-Id`，SSE 返回 `protocolVersion` 与 `serverInfo` |
| `notifications/initialized` | `202` |
| `tools/list` | 4 个工具，`purchase` 的 `inputSchema` 必填 `customerName` / `items` |
| 参数拦截 | zod 拒绝负数数量、字符串 `productId`、缺 `customerName`、空 `items` |
| 业务失败 | `isError: true` + 结构化 `text`，不断开会话 |
| 会话 | 未知会话 `404`（`-32001`）；无会话非 initialize `400`（`-32600`）；无会话 GET/DELETE `400` |
| 传输协商 | 缺少 `text/event-stream` 返回 `406`；不支持的 `MCP-Protocol-Version` 返回 `400` |
| 会话上限/回收 | 达到 `MCP_MAX_SESSIONS` 返回 `503`；注入未来时间触发空闲回收后旧会话 `404` |
| 双响应模式 | `MCP_JSON_RESPONSE=true` 时 `Content-Type` 为 `application/json`，默认 `text/event-stream` |
| DELETE | `200` 后 `sessionManager.size === 0`，旧会话请求 `404` |
| 异常 | MCP 服务创建失败返回 `500`（`-32603`），响应体不含内部错误文案 |

### 5.3 LLM 协议（DeepSeek）

| 断言点 | 期望 |
| --- | --- |
| 请求地址 | `${baseUrl}/chat/completions`，尾部斜杠不产生双斜杠，保留 `/v1` |
| 请求字段 | `model`、`stream: true`、`max_tokens`、`temperature`、`Authorization: Bearer <key>` |
| 工具字段 | 有工具时传 `tools` 与 `tool_choice: 'auto'`；无工具时不传空数组 |
| 流式聚合 | `content` 逐片拼接，`reasoning_content` 单独聚合 |
| 分片合并 | `tool_calls` 按 `index` 累积 `arguments`，后续分片可覆盖 `id`，过滤 `name` 为空的分片 |
| 容错 | 脏数据行、空行、`[DONE]` 均不中断流 |
| 异常 | 非 2xx 抛 `LlmApiError`（带 `status` 与 ≤300 字符响应片段）；空响应体、网络错误、超时、取消同样包装为 `LlmApiError` |

### 5.4 Agent 编排

| 断言点 | 期望 |
| --- | --- |
| 无工具调用 | 1 轮返回正文，`rounds === 1` |
| 工具闭环 | 先 `assistant(tool_calls)`，再逐条 `tool(tool_call_id)`，最后返回正文 |
| 多轮 | 两轮工具调用（先查库存再下单）完整执行 |
| 轮次上限 | 模型持续返回工具调用时，达到 `maxToolRounds` 后收尾，不死循环 |
| 兜底 ID | 缺 `tool_calls[].id` 时生成 `call_<name>`，保证协议字段非空 |
| 工具失败 | 非法 JSON 参数、执行异常、`isError: true` 都以错误记录回填，模型继续推理 |
| 入参校验 | 空白消息、超 4000 字符消息直接拒绝 |
| 历史清洗 | 丢弃 `system` / `tool` 与非对象消息；单条截断 4000 字；只保留最近 20 条；非数组 history 安全忽略 |
| 不可变 | `listTools()` 返回副本，外部修改不影响内部 |

### 5.5 Web API

| 断言点 | 期望 |
| --- | --- |
| `GET /api/tools` | `200` 返回 `{ tools }`；依赖不可用 `503` |
| `POST /api/call-tool` | 空名称 `400`；非法名称 `400`；`args` 非对象 `400`；未注册 `404`；成功返回 `{ result }`；异常 `502` 且不含堆栈 |
| `POST /api/chat` | 返回 `{ response, toolCalls }`；空消息 `400`；处理器异常 `500` |
| `POST /api/chat_sse` | `Content-Type: application/x-ndjson`；`stream_start → 增量 → stream_end`；处理器异常时流内输出 `error` + `stream_end` |
| 静态资源 | `GET /` 返回 HTML；目录穿越被阻止；未知路径 `404` |
| 体积 | 请求体超过 256KB 返回 `413` |
| 安全头 | `X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`，无 `X-Powered-By` |

### 5.6 客户端传输层

| 维度 | 断言 |
| --- | --- |
| 流式完整性 | 逐字符喂入、CRLF / 单独 CR、多行 `data`、半事件、`flush()` 均不丢消息 |
| 分块边界 | 单条脏 JSON 事件只触发 `onerror`，后续消息继续投递 |
| 会话 | initialize 捕获 `Mcp-Session-Id`；后续请求携带会话与协议版本头 |
| 双响应 | SSE 与 `application/json` 响应都能驱动 SDK 完成调用 |
| 连接复用 | 多次 POST 复用同一 TCP 连接（服务端观察 `remotePort` 一致） |
| 背压 | 高水位设为 2、消费者每条延迟 2ms，30 条消息顺序完整不丢 |
| 取消 | `notifications/cancelled` 后原请求以 `AbortError` 拒绝，服务端连接关闭 |
| 超时 | 请求超时抛 `StreamableHttpTimeoutError` |
| 重试 | initialize 遇 503 退避重试成功；业务调用默认不重试；`retryPostRequests: true` 后可重试 |
| 会话失效 | 404 抛 `SessionExpiredError` 且不重试 |
| 独立流 | GET 流断开后自动重连并继续接收通知 |
| 关闭 | 发送 DELETE、`onclose` 仅一次、重复 close 幂等、关闭后再发送快速失败 |
| 边界 | 非法 JSON 响应、204 空响应、自定义请求头透传 |

### 5.7 安全专项

| 断言点 | 期望 |
| --- | --- |
| 退款攻击 | 负数数量被拒绝，库存不变 |
| 超卖 | 同一商品拆成两条明细总量超库存时被拒绝，库存不变 |
| 客户名 | 51 字符被拒绝 |
| 失败副作用 | 失败请求不产生订单 |
| 协议层非法参数 | 0 / 负数 / 非法 `productId` / 空客户名调用后库存与订单均不变 |
| 未注册工具 | MCP SDK 返回 `isError: true`（含 `not found`） |
| 路径穿越 | 工具名 `../../etc/passwd` 等返回 `400` |
| 命令注入 | `purchase; rm -rf /`、反引号载荷返回 `400` |
| 原型污染 | `__proto__` 载荷不污染 `Object.prototype` |
| 体积 | 300KB 聊天请求返回 `413` |
| 信息泄露 | 错误响应不含 `    at `、`node_modules`、`sk-` |
| 安全头 | `nosniff`、`no-referrer`，无 `X-Powered-By` |
| XSS | 载荷原样透传给模型，响应为 JSON（不被浏览器当 HTML 解析） |
| 提示词注入 | 历史中的 `system` 消息被丢弃，最终 messages 中仅 1 条 system |
| 伪造工具结果 | 历史中的 `tool` 角色被丢弃 |

## 6. 测试数据与 Mock 管理

| 数据/Mock | 位置 | 说明 |
| --- | --- | --- |
| 默认商品/库存种子 | `server/src/services/inventory-service.ts` 的 `DEFAULT_PRODUCTS` / `DEFAULT_INVENTORY` | 14 个商品；`getProducts` 集成断言返回 14 条 |
| 小型测试数据集 | 各测试文件顶部常量 | 通常 1~2 个商品，便于精确构造边界 |
| Mock DeepSeek | `tests/fixtures/mock-deepseek.ts` | 真实 HTTP + SSE；正文按 3 字符、`arguments` 按 5 字符切片，整体再按 11 字节写出以制造半行 JSON；支持 `rawLines` 脏数据、`status` 错误、`delayMs` 延迟 |
| 假 LLM 客户端 | `tests/fixtures/fake-llm.ts` | 按脚本返回轮次结果，记录每次调用入参，便于断言协议字段 |

约定：

1. 不使用随机值或真实时间做唯一断言；
2. 每个用例自行构造数据，不依赖其他用例的执行顺序；
3. 服务端用例通过 `new ShoppingService({ products, inventory })` 隔离状态，必要时 `reset()`；
4. 需要真实端口的用例统一 `port: 0`（系统分配），并在 `finally` 中 `close()`；
5. `vitest.config.ts` 开启 `restoreMocks` / `clearMocks`，并用 `fileParallelism: false` 串行执行文件，避免端口冲突。

## 7. 用例命名与组织

命名格式：

```text
[模块] 被测行为：条件 → 预期结果
```

示例：`purchase 库存不足时应返回 isError 且不扣减库存`、`DeepSeek 跨 chunk 的工具调用参数应被完整合并`、`历史消息中的 system 注入不应出现在最终 messages 中`。

组织约定：

- 文件名为 `<被测模块>.test.ts`，按 `describe` 分组描述能力域；
- E2E 用例编号 `E2E-01` ~ `E2E-05`；性能用例编号 `PERF-01` ~ `PERF-07`，便于在报告中追踪。

## 8. 覆盖率策略与门禁

阈值（`vitest.config.ts` 与 `scripts/quality-gate.mjs` 保持一致）：

| 指标 | 阈值 | 最近实测 |
| --- | --- | --- |
| 行 | 90% | 93.28% |
| 语句 | 90% | 93.28% |
| 分支 | 85% | 约 86.4% |
| 函数 | 85% | 93.25% |

统计范围与排除项：

- 仅统计 `mcp-shopping-assistant-server/src/**/*.ts` 与 `mcp-shopping-assistant-client/src/**/*.ts`；
- 排除纯类型（`**/types.ts`、`**/types/**`）：无运行时代码；
- 排除 `server/src/index.ts`：仅一行 bootstrap；
- 排除 `client/src/cli-client.ts`、`client/src/web-client.ts`：进程入口，包含 `readline` / `listen` / 信号处理等副作用，其依赖模块均有完整测试。

门禁执行点：

| 环节 | 命令 | 行为 |
| --- | --- | --- |
| 全量 + 覆盖率 | `npm run test:coverage` | 低于阈值直接非 0 退出 |
| 一键门禁 | `npm run quality:gate` | 跑测试与覆盖率 → 校验 `coverage/coverage-summary.json` 四项指标 → 校验 `reports/test-results.json` 失败数为 0 → 输出结论 |
| 本地提交 | `.githooks/pre-commit`（`npm run hooks:install` 启用） | 三份 tsconfig 类型检查 + `quality-gate.mjs` |
| CI | `.github/workflows/ci.yml` | `npm ci`（根 + 两个子包）→ `npm run typecheck` → `npm run quality:gate` → `npm run test:report` → 上传产物 |

覆盖率不达标时先看 `coverage/lcov-report/index.html` 定位未覆盖行，优先补异常与边界分支，不下调阈值。

## 9. 可测试性改造要点

1. 依赖注入：`createApp(deps)`、`createWebServerApp(deps)`、`createShoppingAgent(deps)`、`createDeepSeekClient({ fetchImpl })`；
2. 副作用收敛到入口：`listen`、`readline`、信号处理只出现在 `startServer()` 与 `*-client.ts`；
3. 纯函数优先：配置解析、`SseParser`、工具转换、参数解析均可独立单测；
4. 状态可重置：`ShoppingService` 实例化 + `reset()`，杜绝用例间污染；
5. 日志可静默：`createLogger('silent')` / `silentLogger`；
6. 会话可观测：`createApp()` 返回 `sessionManager`，测试可直接驱动空闲回收与上限分支；
7. 传输层可注入：`random`、`retryJitterRatio`、`logger` 均可替换，保证重试断言确定性。

## 10. 缺陷分级与根因分类

| 级别 | 定义 | 示例 |
| --- | --- | --- |
| P0 | 资金/数据错误，可被外部利用 | 超卖、负数购买、密钥泄露 |
| P1 | 核心链路不可用 | 服务无法启动、工具调用参数残缺 |
| P2 | 部分场景异常 | 多客户端串话、错误码语义错误 |
| P3 | 体验/可维护性问题 | 日志缺失、配置不生效 |

根因分类：需求理解错误、规划/推理错误、规则或提示词缺失、上下文污染、工具选择错误、参数生成错误、工具实现错误、MCP 协议或序列化错误、文件系统或权限问题、命令执行环境问题、模型能力限制、评测断言错误、网络/超时/并发等基础设施问题。

## 11. 风险与后续计划

| 风险 | 影响 | 现有缓解 | 后续方向 |
| --- | --- | --- | --- |
| CI 不调用真实 DeepSeek | 模型侧变更可能未被发现 | 发布前手动 `npm run smoke:live`；协议级 Mock 复刻 SSE | 增加可选的真实链路夜间任务 |
| 内存存储 | 重启丢数据、无法多实例 | `ShoppingService` 抽象出统一出口 | 替换为数据库或远程服务 |
| 性能阈值较宽松 | 中小幅劣化不易发现 | 覆盖 P95、并发、内存增长的数量级探测 | 引入 k6 / autocannon 压测 |
| 前端仅冒烟 | UI 交互缺陷可能遗漏 | 静态资源可访问性用例 | 引入 Playwright 做浏览器级 E2E |
| 无身份认证 | 公网暴露风险 | Origin/CORS 白名单、体积与会话上限 | 网关层鉴权/限流，或增加 token 校验 |
