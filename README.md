[![quality-gate](https://github.com/zenglingni/mcp-shopping-assistant-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/zenglingni/mcp-shopping-assistant-agent/actions/workflows/ci.yml)

# 智能商城 MCP 助手（mcp-shopping-assistant-agent）

基于 **MCP（Model Context Protocol）+ DeepSeek** 的智能商城助手示例项目：服务端以 SSE 方式暴露商品、库存、订单与购买工具，客户端通过 DeepSeek 完成"自然语言 → 工具调用 → 数据落库 → 最终回答"的完整闭环，并配套一套可直接运行的**分层测试体系 + 质量门禁 + CI 流水线**。

- 大模型：**DeepSeek `deepseek-chat`**（OpenAI Chat Completions 兼容协议）
- 服务端：Express + `@modelcontextprotocol/sdk`（SSE 传输）
- 客户端：CLI + Web 两种形态，Web 端提供流式（NDJSON）事件
- 测试：Vitest 3 + V8 覆盖率 + supertest，覆盖率门禁 **行 ≥ 90% / 分支 ≥ 85%**

---

## 1. 目录结构

```
mcp-shopping-assistant-agent/
├── mcp-shopping-assistant-server/     # MCP SSE 服务端（主）
│   ├── src/
│   │   ├── app.ts                     # 应用装配（createApp / startServer）
│   │   ├── config.ts                  # 环境配置解析与校验
│   │   ├── logger.ts                  # 分级日志
│   │   ├── mcp-server-tools.ts        # MCP 工具注册（每个连接独立实例）
│   │   ├── services/inventory-service.ts  # 商品/库存/订单领域服务
│   │   ├── types/index.ts             # 领域类型
│   │   └── index.ts                   # 进程入口
│   ├── .env.example
│   └── start_mcp_server.sh
├── mcp-shopping-assistant-client/     # 客户端（主）
│   ├── src/
│   │   ├── config.ts                  # DeepSeek / MCP / Web 配置
│   │   ├── llm/deepseek-client.ts     # DeepSeek 流式客户端（SSE 解析 + 工具分片合并）
│   │   ├── agent/shopping-agent.ts    # Agent 编排（多轮工具调用）
│   │   ├── mcp/connect.ts             # MCP 连接封装
│   │   ├── web-server.ts              # Web API（可注入、可测试）
│   │   ├── web-client.ts              # Web 启动入口
│   │   ├── cli-client.ts              # CLI 入口
│   │   ├── utils.ts                   # 工具结果格式化 / 参数解析
│   │   └── types.ts                   # 共享类型
│   ├── public/                        # 前端静态页面
│   └── .env.example
├── tests/                             # 全项目统一测试目录
│   ├── unit/                          # 单元测试
│   ├── integration/                   # 集成测试
│   ├── e2e/                           # 端到端测试
│   ├── security/                      # 安全测试
│   ├── performance/                   # 性能测试
│   └── fixtures/                      # Mock 大模型 / 假 LLM 客户端
├── scripts/
│   ├── quality-gate.mjs               # 质量门禁（用例 + 覆盖率）
│   ├── generate-test-report.mjs       # 生成 docs/test-report.md
│   └── live-smoke.mjs                 # 真实 DeepSeek 连通性冒烟（手动）
├── docs/
│   ├── test-design.md                 # 测试设计文档
│   └── test-report.md                 # 正式测试报告（自动生成）
├── .github/workflows/ci.yml           # CI 流水线
├── .githooks/pre-commit               # 本地提交前钩子
├── vitest.config.ts                   # 测试底座与覆盖率门禁
└── package.json                       # 根级测试与编排脚本
```

> `mcp-client/` 与 `mcp-sse-server/` 是早期示例副本，仅完成了 DeepSeek 配置替换，不参与测试门禁；学习与开发请使用 `mcp-shopping-assistant-*` 两个主包。

---

## 2. 环境要求

| 依赖 | 版本 |
| --- | --- |
| Node.js | ≥ 20（推荐 22，本项目在 v22.23.2 验证通过） |
| npm | ≥ 9 |
| DeepSeek API Key | 必填（客户端调用模型时使用） |

---

## 3. 安装

```bash
cd mcp-shopping-assistant-agent

# 一次性安装：根目录（测试依赖）+ 服务端 + 客户端
npm run install:all
```

等价的逐条命令：

```bash
npm install
npm install --prefix mcp-shopping-assistant-server
npm install --prefix mcp-shopping-assistant-client
```

---

## 4. 配置 DeepSeek 模型

客户端配置位于 `mcp-shopping-assistant-client/.env`：

```bash
cd mcp-shopping-assistant-client
cp .env.example .env
```

```dotenv
MCP_SERVER_URL=http://localhost:8083/sse

DEEPSEEK_API_KEY=sk-xxxxxxxxxxxxxxxxxxxxxxxx
DEEPSEEK_BASE_URL=https://api.deepseek.com
DEEPSEEK_MODEL=deepseek-chat

LLM_MAX_TOKENS=4096
LLM_TEMPERATURE=0.3
LLM_TIMEOUT_MS=60000

PORT=3000
LOG_LEVEL=info
```

服务端配置位于 `mcp-shopping-assistant-server/.env`：

```dotenv
PORT=8083
ALLOWED_ORIGINS=http://localhost:3000
LOG_LEVEL=info
HEARTBEAT_INTERVAL=30000
MAX_MESSAGE_BYTES=1048576
```

> 安全提示：`.env` 已被 `.gitignore` 忽略，**不要把真实 API Key 提交到仓库**。

---

## 5. 启动与使用（开发环境）

### 5.1 启动服务端

```bash
npm run dev:server
# 或者
cd mcp-shopping-assistant-server && npm run dev
```

启动成功输出：

```
智能商城 MCP SSE 服务器已启动: http://localhost:8083
- SSE 连接端点: /sse
- 消息处理端点: /messages
- 健康检查端点: /health
```

健康检查：

```bash
curl http://localhost:8083/health
```

### 5.2 启动 Web 客户端

```bash
# 另开一个终端
npm run dev:client
# 或者
cd mcp-shopping-assistant-client && npm run start-web
```

浏览器打开 `http://localhost:3000`，即可用自然语言对话，例如：

- “有哪些商品？”
- “商品 2 还有库存吗？”
- “帮我买 2 个商品 1，客户张三”
- “查一下我的订单”

### 5.3 启动 CLI 客户端

```bash
cd mcp-shopping-assistant-client && npm run start
```

输入问题回车即可，`exit` 退出。

### 5.4 生产构建

```bash
npm run build          # 构建服务端与客户端
cd mcp-shopping-assistant-server && npm start
cd mcp-shopping-assistant-client && node dist/web-client.js
```

---

## 6. MCP 工具清单

工具通过 SSE 会话暴露给客户端，客户端再转成 DeepSeek 的 `tools` 定义。

| 工具 | 参数 | 说明 |
| --- | --- | --- |
| `getProducts` | 无 | 返回全部商品（id / name / price / description） |
| `getInventory` | 无 | 返回库存并附带商品详情 |
| `getOrders` | 无 | 返回订单，按下单时间倒序 |
| `purchase` | `customerName: string`、`items: Array<{productId:number, quantity:number}>` | 下单：校验库存 → 扣减 → 生成订单 |

约束：

- `customerName`：1~50 字符；
- `items`：1~20 条；`productId` / `quantity` 必须为**正整数**；
- 同一商品多次出现会先聚合数量再校验库存（防超卖）；
- 业务失败返回 `{ isError: true, content: [{ type: "text", text: "{\"error\":\"...\"}" }] }`。

---

## 7. HTTP 接口

### 7.1 服务端（:8083）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health` | 健康检查（含活跃连接数） |
| GET | `/sse` | 建立 SSE 会话 |
| POST | `/messages?sessionId=xxx` | MCP JSON-RPC 消息入口 |

状态码约定：`400` 缺少 sessionId、`404` 会话不存在、`413` 请求体过大、`500` 服务内部错误。

### 7.2 Web 客户端（:3000）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/tools` | 返回当前可用工具（MCP 不可用时 503） |
| POST | `/api/call-tool` | 直接调用工具，body：`{ name, args }` |
| POST | `/api/chat` | 非流式对话，返回 `{ response, toolCalls }` |
| POST | `/api/chat_sse` | 流式对话（NDJSON） |

流式事件类型：

```text
stream_start
thinking_update { content }
text_delta      { content }
tool_call_request  { data: { id, name, arguments_str } }
tool_call_result   { data: { id, name, args, result | error } }
error           { message }
stream_end
```

状态码约定：`400` 参数非法、`404` 工具不存在/路径不存在、`413` 请求体过大、`502` 工具执行失败、`503` MCP 不可用。

---

## 8. 测试体系

### 8.1 测试底座

| 能力 | 选型 | 说明 |
| --- | --- | --- |
| 测试运行器 | **Vitest 3** | TS/ESM 原生支持，与 Vite 生态一致 |
| 覆盖率 | `@vitest/coverage-v8` | V8 原生覆盖率，结果与运行时一致 |
| HTTP 断言 | **supertest** | Express 路由集成测试 |
| MCP 协议 | `@modelcontextprotocol/sdk` 的 `InMemoryTransport` / `SSEClientTransport` | 真实 JSON-RPC 链路 |
| 大模型 | 自研 Mock DeepSeek（HTTP + SSE） | 离线、确定性、零成本 |

`vitest.config.ts` 中的自定义插件负责把源码里 NodeNext 风格的 `./xxx.js` 导入映射到 `./xxx.ts`，因此**无需修改业务源码的导入后缀**。

### 8.2 分层与用例数

| 测试层 | 目录 | 用例数 | 主要内容 |
| --- | --- | --- | --- |
| 单元测试 | `tests/unit` | 140 | 配置解析、日志、工具函数、领域服务、SSE 解析、Agent 编排 |
| 集成测试 | `tests/integration` | 45 | MCP 工具接口、服务端 HTTP、Web API（supertest） |
| 端到端测试 | `tests/e2e` | 5 | HTTP + Agent + Mock DeepSeek + MCP 全链路 |
| 安全测试 | `tests/security` | 15 | 输入校验、越权、注入、原型污染、信息泄露 |
| 性能测试 | `tests/performance` | 7 | 延迟 P95、并发、内存增长 |

### 8.3 常用命令

```bash
npm test                  # 全量测试（不生成覆盖率）
npm run test:unit         # 仅单元测试
npm run test:integration  # 仅集成测试
npm run test:e2e          # 仅端到端测试
npm run test:security     # 仅安全测试
npm run test:performance  # 仅性能测试

npm run test:coverage     # 全量 + 覆盖率（低于阈值会失败）
npm run test:watch        # 监听模式（开发时使用）
npm run quality:gate      # 质量门禁（用例 + 覆盖率 + 结论）
npm run test:report       # 生成 docs/test-report.md
```

### 8.4 覆盖率门禁

`vitest.config.ts`：

```ts
thresholds: {
  lines: 90,
  branches: 85,
  functions: 85,
  statements: 90,
}
```

当前实测（详见 [测试报告](docs/test-report.md)）：

| 指标 | 阈值 | 实际 |
| --- | --- | --- |
| 行覆盖率 | ≥ 90% | 95.5% |
| 分支覆盖率 | ≥ 85% | 89.59% |
| 函数覆盖率 | ≥ 85% | 92.68% |
| 语句覆盖率 | ≥ 90% | 95.5% |
| 用例通过率 | 100% | 212 / 212 |

排除项（在 `vitest.config.ts` 中显式声明，并在测试设计文档说明理由）：纯类型文件、三个进程入口文件。

---

## 9. 自动化流水线

### 9.1 GitHub Actions

`.github/workflows/ci.yml` 在 `push` / `pull_request` 时自动执行：

1. 安装根目录、服务端、客户端依赖（`npm ci`）；
2. `npm run typecheck`（三份 tsconfig 全部检查）；
3. `npm run quality:gate`（用例 0 失败 + 覆盖率达标）；
4. `npm run test:report` 生成报告；
5. 上传 `reports/`、`coverage/`、`docs/test-report.md` 产物。

任一步骤失败 → Job 红灯 → PR 无法合并。

### 9.2 本地 pre-commit 钩子

```bash
npm run hooks:install     # 一次性执行，等价于 git config core.hooksPath .githooks
```

此后每次 `git commit` 都会自动执行：类型检查 → 全量测试 + 覆盖率门禁。

紧急情况可临时跳过（不建议）：`git commit --no-verify`。

### 9.3 质量门禁脚本

```bash
npm run quality:gate
```

输出示例：

```
========== 校验覆盖率硬指标 ==========
✅ lines: 95.5%（阈值 90%）
✅ branches: 89.59%（阈值 85%）
✅ functions: 92.68%（阈值 85%）
✅ statements: 95.5%（阈值 90%）

========== 校验用例执行结果 ==========
用例总数: 212，通过: 212，失败: 0

✅ 质量门禁通过：可以合并
```

---

## 10. 测试工程化最佳实践

### 10.1 可测试性改造建议

1. **依赖注入优于全局单例**：`createApp(deps)` / `createWebServerApp(deps)` / `createShoppingAgent(deps)`；
2. **把副作用收敛到入口**：`listen`、`readline`、信号处理只出现在 `*-client.ts` / `startServer()`；
3. **纯函数优先**：SSE 解析、参数校验、工具转换不依赖 IO；
4. **可注入 `fetch`**：`createDeepSeekClient({ fetchImpl })`，避免全局网络拦截；
5. **状态可重置**：`ShoppingService.reset()` 保证用例隔离；
6. **日志可静默**：`createLogger('silent')`，测试输出干净且更快。

### 10.2 Mock 数据统一管理

- 统一放在 `tests/fixtures/`，禁止在各测试文件重复实现；
- Mock DeepSeek 严格复刻真实 SSE 格式（`data:` 行、`[DONE]`、`tool_calls` 分片），并**按 11 字节切片**写入，主动制造"半行 JSON"边界；
- 假 LLM 客户端记录每次调用入参，可直接断言协议字段。

### 10.3 用例命名规范

```
[模块] 被测行为：条件 → 预期结果
```

示例：`purchase 库存不足时应返回 isError 且不扣减库存`。

### 10.4 可视化测试报告

- HTML 覆盖率报告：`coverage/lcov-report/index.html`（`npm run test:coverage` 后打开）；
- 机器可读结果：`reports/test-results.json`；
- 正式报告：`docs/test-report.md`（`npm run test:report` 自动生成）；
- CI 中通过 Artifact 下载上述产物。

### 10.5 真实模型验证（手动）

```bash
# 会在本机读取 .env 并向 api.deepseek.com 发起一次最小请求
npm run smoke:live
```

该命令**不进入 CI**，避免密钥外发与额度消耗；发布前建议手动执行一次。

---

## 11. 开发步骤（从零到跑通）

1. `npm run install:all` 安装依赖；
2. 配置 `mcp-shopping-assistant-server/.env` 与 `mcp-shopping-assistant-client/.env`；
3. `npm run dev:server` 启动服务端，`curl http://localhost:8083/health` 确认健康；
4. `npm run dev:client` 启动 Web 客户端，浏览器打开 `http://localhost:3000`；
5. 输入“帮我买 2 个商品 1，客户张三”，观察工具调用面板与库存变化；
6. 修改代码后运行 `npm run test:watch` 做快速回归；
7. 提交前运行 `npm run quality:gate`，或直接 `git commit`（pre-commit 钩子会自动执行）。

## 12. 测试步骤（复现测试结论）

```bash
# 1. 安装依赖
npm run install:all

# 2. 类型检查（三份 tsconfig）
npm run typecheck

# 3. 分层执行（可选）
npm run test:unit
npm run test:integration
npm run test:e2e
npm run test:security
npm run test:performance

# 4. 全量 + 覆盖率（含门禁阈值校验）
npm run test:coverage

# 5. 一键门禁（推荐，CI 同款）
npm run quality:gate

# 6. 生成正式测试报告
npm run test:report
# 产物：docs/test-report.md、coverage/lcov-report/index.html
```

预期结果：212 个用例全部通过；行覆盖率 ≥ 90%、分支覆盖率 ≥ 85%；`quality:gate` 输出“✅ 质量门禁通过”。

---

## 13. 常见问题

**Q1：启动客户端报“缺少 DEEPSEEK_API_KEY”？**
在 `mcp-shopping-assistant-client/.env` 中配置 `DEEPSEEK_API_KEY` 后重启。

**Q2：`/api/tools` 返回 503？**
说明 MCP 服务端未启动或地址不对，检查 `MCP_SERVER_URL` 与 `PORT`，并访问 `http://localhost:8083/health` 确认。

**Q3：模型返回 401 / 402？**
401 表示 Key 无效；402 表示账户余额不足。可先执行 `npm run smoke:live` 定位。

**Q4：端口被占用？**
修改 `.env` 中的 `PORT`，并同步调整客户端的 `MCP_SERVER_URL`。

**Q5：覆盖率不达标怎么办？**
先看 `coverage/lcov-report/index.html` 中未覆盖行，优先补充"异常分支"和"边界分支"用例，不要下调阈值。

**Q6：为什么测试里没有真实调用 DeepSeek？**
为了确定性、零成本与密钥安全；协议层已用 Mock 完整复刻，E2E 仍走真实 HTTP + SSE。真实链路用 `npm run smoke:live` 手动验证。

---

## 14. 安全说明

- API Key 仅存放于 `.env`（已被忽略），不写入代码与日志；
- 服务端限制单条消息 1MB、Web 端限制请求体 256KB；
- 工具名白名单校验，阻断路径穿越/命令注入载荷；
- 历史消息只保留 `user` / `assistant`，阻断提示词注入与伪造工具结果；
- 错误响应不返回堆栈；响应头关闭 `X-Powered-By`，开启 `nosniff`；
- 生产部署建议：启用 HTTPS、配置 `ALLOWED_ORIGINS` 白名单、使用进程管理器与反向代理。

---

## 15. 文档索引

- [测试设计文档](docs/test-design.md)
- [正式测试报告](docs/test-report.md)
- [真实 DeepSeek 链路验证记录](docs/live-verification.md)
- [服务端说明](mcp-shopping-assistant-server/README.md)
- [客户端说明](mcp-shopping-assistant-client/README.md)

## 16. License

MIT
