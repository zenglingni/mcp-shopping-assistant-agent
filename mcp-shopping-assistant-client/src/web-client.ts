/**
 * Web 客户端启动入口（bootstrap）。
 *
 * 只负责"装配与生命周期管理"，业务逻辑全部在可测试模块中：
 * - connectMcpServer：MCP 连接
 * - createDeepSeekClient：DeepSeek 流式客户端
 * - createShoppingAgent：工具调用编排
 * - createWebServerApp：HTTP 路由
 *
 * 说明：本文件属于进程入口，包含 listen / 信号处理等副作用，
 * 因此被排除在单元测试覆盖率统计之外（其依赖的模块均有完整测试）。
 */
import 'dotenv/config';
import { assertLlmConfig, config } from './config.js';
import { createLogger } from './logger.js';
import { createDeepSeekClient } from './llm/deepseek-client.js';
import { createShoppingAgent } from './agent/shopping-agent.js';
import { connectMcpServer, type McpConnection } from './mcp/connect.js';
import { createWebServerApp } from './web-server.js';
import { toOpenAiTools } from './utils.js';
import type { OpenAiToolDefinition } from './types.js';

const logger = createLogger(config.logLevel);

/** MCP 连接实例（懒加载，连接失败后下次请求会重试） */
let connection: McpConnection | null = null;

/** 已注册的工具定义（连接成功后填充） */
let toolDefinitions: OpenAiToolDefinition[] = [];

/** 正在进行的连接过程，避免并发重复连接 */
let connecting: Promise<void> | null = null;

/**
 * 确保 MCP 连接可用。
 *
 * 采用懒加载 + 单飞（single-flight）模式：
 * - 多个并发请求只会触发一次连接；
 * - 连接失败不会缓存失败状态，下一次请求会重新尝试。
 */
async function ensureConnected(): Promise<void> {
  if (connection) return;
  if (connecting) return connecting;

  connecting = (async () => {
    const conn = await connectMcpServer(config.mcp.serverUrl, { logger });
    const tools = await conn.listTools();
    connection = conn;
    toolDefinitions = toOpenAiTools(tools);
    logger.info(`MCP 工具注册完成，共 ${toolDefinitions.length} 个`);
  })();

  try {
    await connecting;
  } finally {
    // 无论成功失败都释放单飞锁，失败后允许重试
    connecting = null;
  }
}

/**
 * 获取工具列表。
 *
 * 未连接时先尝试连接；连接失败抛出异常，由路由转为 503。
 */
async function getTools(): Promise<OpenAiToolDefinition[]> {
  await ensureConnected();
  return toolDefinitions;
}

/** 调用 MCP 工具 */
async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  await ensureConnected();
  if (!connection) throw new Error('MCP 客户端未初始化');
  return connection.callTool(name, args);
}

async function main(): Promise<void> {
  // 启动前快速校验配置，缺少 API Key 时给出明确提示而不是等到用户提问
  assertLlmConfig(config);

  const llm = createDeepSeekClient({
    apiKey: config.llm.apiKey,
    baseUrl: config.llm.baseUrl,
    model: config.llm.model,
    maxTokens: config.llm.maxTokens,
    temperature: config.llm.temperature,
    timeoutMs: config.llm.timeoutMs,
    logger,
  });
  logger.info(`大模型配置: ${llm.model} @ ${llm.endpoint}`);

  // 启动阶段先尝试连接一次，失败也不阻塞 HTTP 服务启动（后续请求会重试）
  try {
    await ensureConnected();
  } catch (error) {
    logger.warn('启动阶段连接 MCP 服务失败，将在收到请求时重试', error);
  }

  const app = createWebServerApp({
    getTools,
    callTool,
    chat: async ({ message, history, emit }) => {
      // 每轮对话前刷新工具列表，保证 MCP 服务端新增工具后无需重启客户端
      const latestTools = await getTools();
      const runtimeAgent = createShoppingAgent({ llm, callTool, tools: latestTools, logger });
      const result = await runtimeAgent.chat({ message, history, emit });
      return { text: result.text };
    },
    logger,
  });

  const server = app.listen(config.web.port, () => {
    logger.info(`Web 客户端已启动: http://localhost:${config.web.port}`);
    logger.info(`MCP 服务地址: ${config.mcp.serverUrl}`);
  });

  /** 优雅关闭：先断开 MCP 连接，再关闭 HTTP 服务 */
  const shutdown = (signal: string): void => {
    logger.info(`接收到 ${signal} 信号，准备关闭`);
    void (async () => {
      try {
        await connection?.close();
      } catch (error) {
        logger.warn('关闭 MCP 连接失败', error);
      }
      server.close(() => process.exit(0));
    })();
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error: unknown) => {
  logger.error('Web 客户端启动失败', error);
  process.exit(1);
});
