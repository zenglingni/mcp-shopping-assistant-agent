# 智能商城 MCP 助手 - 正式测试报告

> 本报告由 `npm run test:report` 根据真实执行结果自动生成，数据来源：
> `reports/test-results.json` 与 `coverage/coverage-summary.json`。

## 1. 测试环境

| 项目 | 值 |
| --- | --- |
| 执行时间 | 2026/12/20 23:34:23 |
| Node.js | v22.23.2 |
| 操作系统 | Darwin 25.6.0 (arm64) |
| 测试框架 | Vitest（V8 覆盖率） |
| 被测范围 | mcp-shopping-assistant-server / mcp-shopping-assistant-client |
| 大模型 | DeepSeek `deepseek-chat`（E2E 使用协议级 Mock，不消耗真实额度） |

## 2. 执行概览

| 指标 | 数值 |
| --- | --- |
| 用例总数 | 278 |
| 通过 | 278 |
| 失败 | 0 |
| 成功率 | 100.00% |
| 最慢用例 | StreamableHttpTransport - 取消与超时 请求超时应抛出 StreamableHttpTimeoutError（1084ms） |

## 3. 分层测试结果

| 测试层 | 文件数 | 用例数 | 通过 | 失败 | 耗时 |
| --- | --- | --- | --- | --- | --- |
| 单元测试 | 9 | 189 | 189 | 0 | 1359ms |
| 集成测试 | 4 | 62 | 62 | 0 | 195ms |
| 端到端测试 | 1 | 5 | 5 | 0 | 772ms |
| 安全测试 | 1 | 15 | 15 | 0 | 41ms |
| 性能测试 | 1 | 7 | 7 | 0 | 187ms |

## 4. 覆盖率数据

| 文件 | 语句 | 分支 | 函数 | 行 |
| --- | --- | --- | --- | --- |
| **合计** | **93.28%** | **86.38%** | **93.25%** | **93.28%** |
| mcp-shopping-assistant-client/src/config.ts | 89.91% | 100% | 85.71% | 89.91% |
| mcp-shopping-assistant-client/src/logger.ts | 100% | 100% | 100% | 100% |
| mcp-shopping-assistant-client/src/utils.ts | 96.55% | 92.15% | 100% | 96.55% |
| mcp-shopping-assistant-client/src/web-server.ts | 94.97% | 80.3% | 100% | 94.97% |
| mcp-shopping-assistant-client/src/agent/shopping-agent.ts | 100% | 88.33% | 87.5% | 100% |
| mcp-shopping-assistant-client/src/llm/deepseek-client.ts | 98.81% | 91.56% | 100% | 98.81% |
| mcp-shopping-assistant-client/src/mcp/connect.ts | 100% | 86.95% | 100% | 100% |
| mcp-shopping-assistant-client/src/mcp/streamable-http-transport.ts | 87.73% | 76.87% | 92.85% | 87.73% |
| mcp-shopping-assistant-server/src/app.ts | 88.81% | 66.66% | 88.88% | 88.81% |
| mcp-shopping-assistant-server/src/config.ts | 100% | 100% | 100% | 100% |
| mcp-shopping-assistant-server/src/logger.ts | 100% | 100% | 100% | 100% |
| mcp-shopping-assistant-server/src/mcp-server-tools.ts | 100% | 91.66% | 100% | 100% |
| mcp-shopping-assistant-server/src/mcp/session-manager.ts | 94.11% | 91.66% | 100% | 94.11% |
| mcp-shopping-assistant-server/src/services/inventory-service.ts | 99.37% | 100% | 69.23% | 99.37% |

## 5. 质量门禁判定

| 门禁项 | 阈值 | 实际 | 结论 |
| --- | --- | --- | --- |
| 行覆盖率 | ≥ 90% | 93.28% | 通过 |
| 分支覆盖率 | ≥ 85% | 86.38% | 通过 |
| 函数覆盖率 | ≥ 85% | 93.25% | 通过 |
| 语句覆盖率 | ≥ 90% | 93.28% | 通过 |
| 用例失败数 | = 0 | 0 | 通过 |

**最终结论：✅ 质量门禁通过，允许合并**

## 6. 缺陷修复与验证对照

| 编号 | 缺陷 | 根因分类 | 修复方式 | 回归用例 |
| --- | --- | --- | --- | --- |
| D-01 | 服务端 `index.ts` 引用不存在的 `./mcp-sse-server`，构建/启动必然失败 | 工具实现错误 | 改为调用 `startServer()` | 构建检查 / 集成测试 |
| D-02 | 多客户端共享同一个 McpServer，消息串台 | 架构缺陷 | 每个会话创建独立 McpServer，共享领域服务 | server-http 多客户端并发用例 |
| D-03 | 同一商品重复下单可绕过库存校验（超卖） | 业务逻辑缺陷 | 按商品聚合数量后再校验库存 | inventory-service / security 超卖用例 |
| D-04 | 负数购买会"退款"并增加库存 | 输入校验缺失 | `int().positive()` + 业务层校验 | security 负数购买用例 |
| D-05 | 流式 tool_calls 分片未合并，工具参数残缺 | MCP/LLM 协议错误 | 按 index 累积合并参数 | deepseek-client 分片合并用例 |
| D-06 | SSE 解析按 chunk 直接 split，半行 JSON 丢失 | 工具实现错误 | 缓冲区按行解析，跨 chunk 拼接 | deepseek-client 跨 chunk 用例 |
| D-07 | 工具结果以 role:user 回填，协议不合法 | LLM 协议错误 | 改为 assistant(tool_calls) + tool(tool_call_id) | agent 协议断言用例 |
| D-08 | 仅支持一轮工具调用 | 规划能力缺陷 | 多轮循环 + 最大轮次保护 | agent 两轮调用 / 防死循环用例 |
| D-09 | 历史消息未过滤，可注入 system 角色 | 安全缺陷 | 只保留 user/assistant 纯文本并限长 | security 提示词注入用例 |
| D-10 | MCP 业务错误（isError）被当作成功 | 可观测性缺陷 | 识别 isError 并标记失败 | agent / e2e 库存不足用例 |
| D-11 | `.env` 从未被加载，PORT/CORS 配置不生效 | 配置缺陷 | 引入 dotenv/config + 配置校验 | config 单元测试 |
| D-12 | Web 工具调用无工具名白名单，存在越权风险 | 安全缺陷 | 工具名格式校验 + 注册表校验 | web-api / security 用例 |
| D-13 | 请求体无大小限制，存在内存攻击风险 | 安全缺陷 | 服务端 1MB / Web 端 256KB 限制 | 413 用例 |
| D-14 | 缺少统一错误处理与 404 语义 | 工程质量缺陷 | 400/404/413/502/503 分层语义 + 全局错误处理 | 集成/安全用例 |
| D-15 | 传输协议仍为旧版 SSE（GET /sse + POST /messages），不符合 MCP 最新规范 | 协议实现陈旧 | 迁移至 Streamable HTTP 单端点 /mcp（POST/GET/DELETE + Mcp-Session-Id） | streamable-http-protocol / server-http 用例 |
| D-16 | 会话无空闲回收、无并发上限，存在资源耗尽风险 | 可靠性缺陷 | 空闲超时回收 + 最大会话数 + DELETE 主动释放 | 协议会话生命周期用例 |
| D-17 | 客户端传输层缺乏背压、真实取消与重试能力，慢消费者/网络抖动下易丢消息与泄漏连接 | 客户端工程缺陷 | 自研 Streamable HTTP 传输层（SSE 增量解析、有界队列背压、AbortController、指数退避、keep-alive 连接池） | streamable-http-transport（26 条）+ mcp-connect（4 条） |

## 7. 失败用例明细

无失败用例。

## 8. 遗留风险与说明

1. 真实 DeepSeek 接口调用未纳入自动化门禁：E2E 使用"协议级 Mock"（严格复刻 OpenAI/DeepSeek SSE 分片格式），
   避免密钥泄露与额度消耗；如需真实链路验证，请手动执行 `npm run smoke:live`（需要显式同意外发请求）。
2. 数据存储为进程内内存实现，重启后数据重置；生产环境需替换为数据库（领域服务已预留统一出口）。
3. 性能测试阈值为"防劣化"宽松阈值，不能替代生产环境压测。
4. 历史副本目录 `mcp-client` / `mcp-sse-server` 仅完成 DeepSeek 配置替换，未纳入本次测试覆盖范围。
