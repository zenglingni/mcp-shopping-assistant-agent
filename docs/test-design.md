# 测试设计文档

> 适用范围：`mcp-shopping-assistant-server`（MCP SSE 服务端）与 `mcp-shopping-assistant-client`（DeepSeek 客户端）
> 文档版本：v1.0
> 对应测试框架：Vitest 3 + @vitest/coverage-v8 + supertest

---

## 1. 测试目标

1. 验证"用户提问 → DeepSeek 决策 → MCP 工具调用 → 数据落库 → 最终回答"全链路可用；
2. 用确定性测试覆盖核心业务规则（库存、订单、金额），防止超卖、负数扣减等资金类缺陷；
3. 对 MCP 协议交互（tools/list、tools/call、SSE 传输、参数 Schema）建立回归防线；
4. 对安全边界（输入校验、越权、注入、数据泄露、请求体放大）建立专项用例；
5. 建立可执行的质量门禁：**行覆盖率 ≥ 90%、分支覆盖率 ≥ 85%、用例失败数 = 0**；
6. 在 CI 与本地 pre-commit 两个环节自动执行，未达标直接阻断合并。

## 2. 测试范围与边界

| 范围 | 是否覆盖 | 说明 |
| --- | --- | --- |
| 服务端领域逻辑（商品/库存/订单） | ✅ | 单元 + 集成 + 安全 |
| 服务端 HTTP/SSE 接口 | ✅ | 真实端口 + 真实 MCP 客户端 |
| 客户端配置加载（DeepSeek） | ✅ | 单元 |
| DeepSeek 流式协议解析 | ✅ | 单元（含跨 chunk、分片合并） |
| Agent 工具调用编排 | ✅ | 单元 + E2E |
| Web 客户端 API | ✅ | 集成（supertest） |
| 真实 DeepSeek 网络调用 | ⚠️ 手动 | `npm run smoke:live`，默认不进入 CI（密钥安全 + 额度成本） |
| 数据库/持久化 | ❌ 不在范围 | 当前为内存实现，已预留服务出口 |
| 历史副本 `mcp-client` / `mcp-sse-server` | ❌ 不在范围 | 仅完成 DeepSeek 配置替换 |
| 浏览器 UI 渲染 | ❌ 不在范围 | 前端静态资源仅做可访问性冒烟 |

## 3. 测试分层策略

```
tests/
├── unit/          # 单元测试：纯函数、领域服务、配置、协议解析（毫秒级，无 IO）
├── integration/   # 集成测试：MCP 工具接口、HTTP 路由、跨模块装配（秒级，本地端口）
├── e2e/           # 端到端：HTTP + Agent + Mock DeepSeek + MCP 全链路（真实网络栈）
├── security/      # 安全：输入校验、越权、注入、原型污染、信息泄露
└── performance/   # 性能：延迟分位数、并发、内存增长（防劣化阈值）
```

分层原则：

1. **越靠下越稳定**：单元测试不依赖端口、网络、时钟，可高频执行；
2. **越靠上越真实**：E2E 使用真实 HTTP + 真实 MCP 客户端，只替换外部大模型；
3. **同一缺陷只在最合适的一层做主断言**，避免重复用例带来的维护成本。

## 4. 测试用例设计方法

每个功能点按"正向 / 边界 / 异常"三类场景设计，核心路径示意：

| 功能 | 正向 | 边界 | 异常 |
| --- | --- | --- | --- |
| 查询商品 | 返回商品列表 | 空列表、库存缺商品详情 | 服务异常 |
| 下单 | 正常扣减库存、金额正确 | 刚好等于库存、20 条明细、客户名 50 字 | 未知商品、库存不足、负数/小数/字符串参数 |
| 重复商品 | 聚合为一条明细 | 聚合后刚好等于库存 | 聚合后超库存（超卖） |
| SSE 连接 | 建连 + 心跳 | 多客户端并发 | 会话不存在、超大报文、连接中断 |
| DeepSeek 流式 | 正文聚合、工具调用合并 | 跨 chunk 半行、UTF-8 多字节被切断 | 非 2xx、空响应体、超时、取消、脏数据行 |
| Agent | 单轮问答、两轮工具 | 最大轮次、空历史、无工具 | 参数非法 JSON、工具抛错、isError、模型限流 |
| Web API | tools/chat/chat_sse | 空历史、长消息 | 空消息、非法工具名、未注册工具、413 |

## 5. 关键断言设计

### 5.1 协议断言（LLM）

- 请求体必须包含 `model=deepseek-chat`、`stream=true`、`Authorization: Bearer`；
- 存在工具时必须传 `tools` 与 `tool_choice=auto`；无工具时不得传空 `tools`；
- 工具结果回填顺序必须是 `assistant(tool_calls)` → `tool(tool_call_id)`；
- `tool_call_id` 必须与请求一致，缺失时生成兜底 ID。

### 5.2 协议断言（MCP）

- `tools/list` 返回 4 个工具，`purchase` 的 JSON Schema 必填 `customerName` / `items`；
- 非法参数由 zod 在协议层拒绝（负数、字符串 ID、空数组）；
- 业务错误以 `{ isError: true, content: [...] }` 返回，不抛裸异常。

### 5.3 数据一致性断言

- 下单成功：库存精确扣减、订单金额 = Σ(单价 × 数量)、订单号自增；
- 下单失败：库存不变、订单不落库（事务性）；
- 返回值均为深拷贝，外部修改不影响内部状态。

### 5.4 安全断言

- 工具名白名单：`^[A-Za-z][A-Za-z0-9_]{0,63}$`；
- 历史消息仅接受 `user` / `assistant`，`system` / `tool` 一律丢弃；
- `__proto__` 载荷不污染 `Object.prototype`；
- 错误响应不包含堆栈、`node_modules` 路径、`sk-` 前缀密钥；
- 响应头包含 `X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`，且无 `X-Powered-By`。

## 6. 测试数据与 Mock 管理

| 数据/Mock | 位置 | 说明 |
| --- | --- | --- |
| 商品/库存种子数据 | `services/inventory-service.ts` 内 `DEFAULT_*` | 测试通过构造函数注入小型数据集，保证断言精确 |
| 小型测试数据集 | 各测试文件顶部常量 | 2 个商品 + 精确库存，便于构造边界 |
| Mock DeepSeek | `tests/fixtures/mock-deepseek.ts` | 真实 HTTP + SSE，按 11 字节切片模拟半行 JSON |
| 假 LLM 客户端 | `tests/fixtures/fake-llm.ts` | 可编排返回/抛错，记录调用入参 |

约定：

1. 禁止在测试中使用 `Math.random()` 或当前时间做唯一断言；
2. 每个用例自行构造数据，不依赖其它用例的执行结果；
3. 服务端使用 `ShoppingService` 实例隔离，必要时调用 `reset()`；
4. 需要真实端口的用例统一使用 `port: 0`（系统分配），结束后 `close()`。

## 7. 用例命名规范

```
[模块] 被测行为：条件 → 预期结果
```

示例：

- `purchase 库存不足时应返回 isError 且不扣减库存`
- `DeepSeek 跨 chunk 的工具调用参数应被完整合并`
- `Agent 历史消息中的 system 注入不应出现在最终 messages 中`

测试文件命名：`<被测模块>.test.ts`；E2E/性能用例 ID 前缀分别为 `E2E-xx`、`PERF-xx`，便于在报告中追踪。

## 8. 覆盖率策略与门禁

| 指标 | 阈值 | 说明 |
| --- | --- | --- |
| 行覆盖率 | 90% | 未覆盖行集中在进程入口与极端分支 |
| 分支覆盖率 | 85% | 重点覆盖校验分支与错误分支 |
| 函数覆盖率 | 85% | — |
| 语句覆盖率 | 90% | — |

排除项及理由：

- `src/index.ts`、`cli-client.ts`、`web-client.ts`：进程入口，包含 `listen` / `readline` / 信号处理等副作用；
- `types.ts` / `types/**`：纯类型声明，无运行时代码。

门禁执行点：

1. 本地 `pre-commit`（`.githooks/pre-commit`）：类型检查 + 全量测试 + 覆盖率；
2. CI（`.github/workflows/ci.yml`）：push / PR 自动触发，失败即红灯，阻断合并；
3. 手动：`npm run quality:gate`。

## 9. 可测试性改造要点

1. **依赖注入**：`createApp(deps)`、`createWebServerApp(deps)`、`createShoppingAgent(deps)` 全部支持注入；
2. **纯函数优先**：配置解析、SSE 解析、工具转换均为纯函数，易于单测；
3. **副作用后置**：端口监听、信号处理收敛在 `startServer()`，被 import 时不产生副作用；
4. **可注入 fetch**：`createDeepSeekClient({ fetchImpl })`，无需拦截全局网络；
5. **状态隔离**：`ShoppingService` 实例化 + `reset()`，杜绝测试间污染；
6. **静默日志**：`createLogger('silent')`，避免日志干扰断言与拖慢执行。

## 10. CI 门禁设计

```
PR / Push
   │
   ├─ npm ci（根 + server + client）
   ├─ npm run typecheck            # 三份 tsconfig 全部通过
   ├─ npm run quality:gate         # 用例 0 失败 + 覆盖率达标
   ├─ npm run test:report          # 生成 docs/test-report.md
   └─ 上传 reports / coverage 产物
```

失败策略：任一步骤非 0 退出码 → Job 失败 → GitHub PR 检查变红 → 阻止合并。

## 11. 缺陷分级与根因分类

| 级别 | 定义 | 示例 |
| --- | --- | --- |
| P0 | 资金/数据错误，可被外部利用 | 超卖、负数购买、密钥泄露 |
| P1 | 核心链路不可用 | 服务启动失败、工具调用参数残缺 |
| P2 | 部分场景异常 | 多客户端串台、错误码语义错误 |
| P3 | 体验/可维护性问题 | 日志缺失、配置不生效 |

根因分类采用：需求理解错误、规划或推理错误、Prompt/规则缺失、上下文丢失或污染、工具选择错误、参数生成错误、工具实现错误、MCP 协议或序列化错误、文件系统或权限问题、命令执行环境问题、模型能力限制、评测断言错误、网络/超时/并发/基础设施问题。

## 12. 风险与后续计划

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| 未在 CI 调用真实 DeepSeek | 模型侧变更可能未被发现 | 发布前手动执行 `npm run smoke:live`；关注官方变更公告 |
| 内存存储 | 重启丢数据、无法多实例 | 抽象 `ShoppingService`，后续替换数据库实现 |
| 性能阈值宽松 | 无法发现中小幅劣化 | 生产前补充压测（k6 / autocannon） |
| 前端仅冒烟 | UI 交互缺陷可能遗漏 | 后续引入 Playwright 做浏览器级 E2E |
