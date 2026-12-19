# mcp-shopping-assistant-client

智能商城 MCP 客户端：接入 **DeepSeek `deepseek-chat`**，通过 MCP 工具完成商品查询、库存查询、订单查询与下单。

完整说明（安装、配置、测试、质量门禁）见仓库根目录 [README](../README.md)。

## 模块职责

| 文件 | 职责 |
| --- | --- |
| `src/config.ts` | 读取 `DEEPSEEK_API_KEY` / `DEEPSEEK_BASE_URL` / `DEEPSEEK_MODEL`，解析并校验配置 |
| `src/llm/deepseek-client.ts` | DeepSeek 流式客户端：SSE 缓冲解析、工具调用分片按 index 合并、超时/取消处理 |
| `src/agent/shopping-agent.ts` | Agent 编排：多轮"模型 → 工具 → 模型"，按 OpenAI 协议回填 `role:"tool"` 结果 |
| `src/mcp/connect.ts` | MCP SSE 连接封装（listTools / callTool / close） |
| `src/web-server.ts` | Web API（可依赖注入，便于测试）：`/api/tools`、`/api/call-tool`、`/api/chat`、`/api/chat_sse` |
| `src/web-client.ts` | Web 进程入口（连接 MCP、装配 Agent、监听端口） |
| `src/cli-client.ts` | CLI 交互入口 |

## 配置

```bash
cp .env.example .env
```

```dotenv
MCP_SERVER_URL=http://localhost:8083/sse
DEEPSEEK_API_KEY=sk-xxxxxxxx
DEEPSEEK_BASE_URL=https://api.deepseek.com
DEEPSEEK_MODEL=deepseek-chat
PORT=3000
```

## 运行

```bash
npm install
npm run start-web   # Web 客户端：http://localhost:3000
npm run start       # CLI 客户端
npm run build       # 编译到 dist/
```

> 需先启动服务端：`cd ../mcp-shopping-assistant-server && npm run dev`

## 测试

测试位于仓库根目录，统一使用 Vitest：

```bash
cd ..
npm run test:unit          # 单元测试（含 DeepSeek 流式解析）
npm run test:integration   # Web API 集成测试
npm run test:e2e           # 全链路 E2E（Mock DeepSeek）
```

## 关键修复

1. 移除硬编码火山方舟 ARK 端点与模型 ID，改为 DeepSeek 环境变量驱动；
2. 流式 `tool_calls` 分片按 `index` 合并后再执行，修复工具参数残缺；
3. 工具结果改为 `role:"tool"` + `tool_call_id` 回填，符合 OpenAI 工具调用协议；
4. 支持多轮工具调用（如"先查库存再下单"）；
5. 历史消息仅保留 `user` / `assistant`，阻断 system 角色注入；
6. 识别 MCP `isError` 结果，避免把业务失败当成功展示。
