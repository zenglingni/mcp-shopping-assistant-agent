/**
 * Web 客户端启动入口（bootstrap）。
 *
 * 只负责"装配与生命周期管理"，业务逻辑全部在可测试模块中：
 * - connectMcpServer：MCP 连接
 * - createDeepSeekClient：DeepSeek 流式客户端
 * - createShoppingAgent：工具调用编排
 * - createWebServerApp：HTTP 路由
 *
 * 启动顺序（任一步失败都不应让服务"半死"）：
 * 1. assertLlmConfig：缺 API Key 直接退出（fail fast，避免用户提问时才 401）；
 * 2. 创建 LLM 客户端（纯对象，不发起网络请求）；
 * 3. 尝试连接 MCP —— **失败只告警不退出**，因为 MCP 可能比本服务晚启动，
 *    后续请求会通过 ensureConnected 重试；
 * 4. 创建 Express app 并 listen；
 * 5. 注册 SIGINT / SIGTERM 优雅关闭。
 *
 * 连接管理采用"懒加载 + 单飞（single-flight）"：
 * - 单飞：把进行中的连接 Promise 存到 `connecting`，并发请求共享同一次连接，
 *   避免 N 个请求同时握手产生 N 条 MCP 会话；
 * - 不缓存失败：失败后 `connecting` 被置空，下一次请求会重新尝试（MCP 可后启）；
 * - 成功后把工具定义快照到 `toolDefinitions`，供 /api/tools 与 Agent 复用。
 *
 * 说明：本文件属于进程入口，包含 listen / 信号处理等副作用，
 * 因此被排除在单元测试覆盖率统计之外（其依赖的模块均有完整测试）。
 */
import 'dotenv/config';
import { assertLlmConfig, config, toMcpTransportOptions } from './config.js';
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
 *
 * @returns 连接与工具列表均已就绪时 resolve
 * @throws 连接失败或 tools/list 失败时抛出底层异常，由调用方（路由）转为 503
 *
 * 注意：
 * - 只有"连接成功"才会给 connection 赋值，因此 /api/call-tool 中 connection 一定有值；
 * - 工具列表只在连接成功时快照一次，之后不会主动刷新（已连接时本函数直接返回）；
 *   若 MCP 端新增工具，需要重启本客户端才会生效；
 * - 赋值顺序是先 connection 后 toolDefinitions，确保任何读到 toolDefinitions 的地方
 *   都已有可用连接。
 */
async function ensureConnected(): Promise<void> {
  if (connection) return;
  if (connecting) return connecting;

  connecting = (async () => {
    const conn = await connectMcpServer(config.mcp.serverUrl, {
      logger,
      transport: toMcpTransportOptions(config),
    });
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
 *
 * @returns OpenAI 兼容的工具定义数组（内部快照，调用方不应修改）
 */
async function getTools(): Promise<OpenAiToolDefinition[]> {
  await ensureConnected();
  return toolDefinitions;
}

/**
 * 调用 MCP 工具（透传给连接层，不做参数校验——校验在 /api/call-tool 路由完成）。
 *
 * @param name 工具名（调用方已保证格式合法且在白名单内）
 * @param args 工具参数对象
 * @returns MCP 原始结果（可能是 { content, isError } 结构）
 * @throws MCP 未初始化或底层调用失败
 */
async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  await ensureConnected();
  // 理论上 ensureConnected 成功后 connection 必不为空，这里的判空是类型收窄 + 兜底
  if (!connection) throw new Error('MCP 客户端未初始化');
  return connection.callTool(name, args);
}

/**
 * 进程主流程：校验配置 → 建 LLM 客户端 → 连接 MCP → 启动 HTTP 服务 → 注册关闭钩子。
 *
 * @returns listen 成功即返回（不等待服务生命周期结束）
 * @throws 配置缺失（无 API Key）或端口占用等启动期错误
 */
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
      // 每轮对话前取一次工具列表：确保 MCP 已连接（未连接会在此触发重连，
      // 失败则由路由层转成 503/502）。
      // 注：已连接时返回的是启动期快照，不会主动刷新工具定义。
      const latestTools = await getTools();
      // 每次请求新建 Agent：Agent 在 create 时快照工具定义，
      // 这样单次对话内工具列表稳定，不同请求之间也不会互相影响。
      const runtimeAgent = createShoppingAgent({ llm, callTool, tools: latestTools, logger });
      const result = await runtimeAgent.chat({ message, history, emit });
      // 只回传最终文本：流式增量已通过 emit 实时下发，无需在此重复返回
      return { text: result.text };
    },
    logger,
  });

  const server = app.listen(config.web.port, () => {
    logger.info(`Web 客户端已启动: http://localhost:${config.web.port}`);
    logger.info(`MCP 服务地址: ${config.mcp.serverUrl}`);
  });

  /**
   * 优雅关闭：先断开 MCP 连接，再关闭 HTTP 服务。
   *
   * 顺序理由：先断上游（发送 DELETE 结束 MCP 会话），再停止接收新请求，
   * 避免关闭过程中仍有请求向已断开的 MCP 发起调用。
   * 使用 `process.once`：重复信号（如连按两次 Ctrl+C）不再重复触发关闭流程。
   *
   * @param signal 触发关闭的信号名，仅用于日志
   */
  const shutdown = (signal: string): void => {
    logger.info(`接收到 ${signal} 信号，准备关闭`);
    void (async () => {
      try {
        await connection?.close();
      } catch (error) {
        logger.warn('关闭 MCP 连接失败', error);
      }
      // server.close 只是"停止接受新连接"，回调在现有连接全部结束后触发；
      // 这里用回调内的 exit(0) 保证不会在流式响应写到一半时强杀进程。
      server.close(() => process.exit(0));
    })();
  };
  // once 而非 on：确保关闭逻辑只执行一次
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

// 启动期错误（配置缺失、端口被占用等）无恢复可能，记录后以非 0 退出码结束进程
main().catch((error: unknown) => {
  logger.error('Web 客户端启动失败', error);
  process.exit(1);
});
