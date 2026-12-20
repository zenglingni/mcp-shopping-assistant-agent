/**
 * 智能商城 MCP 服务端（应用装配层，Streamable HTTP 版）。
 *
 * 架构说明：
 * - createApp()：纯装配函数，返回 Express 应用与会话管理器，不监听端口，便于集成测试；
 * - startServer()：真正监听端口并注册优雅关闭，供生产/开发启动使用；
 * - 模块底部通过 isDirectRun 判断，仅当"直接运行本文件"（npm run dev）时才启动服务，
 *   被测试 import 时不会意外占用端口。
 *
 * 传输协议演进（SSE → Streamable HTTP）：
 * - 旧实现：GET /sse 建立长连接 + POST /messages?sessionId=xxx 回传消息；
 * - 新实现：统一使用 MCP 2025-03-26 规范的 Streamable HTTP，单端点 /mcp：
 *   · POST   /mcp：发送 JSON-RPC 消息（initialize / tools/list / tools/call ...）
 *   · GET    /mcp：建立 SSE 流，接收服务端主动推送（通知、请求）
 *   · DELETE /mcp：客户端主动终止会话
 * - 会话通过响应头 Mcp-Session-Id 传递，后续请求必须回传该头。
 *
 * 安全与健壮性：
 * 1. 隐藏 X-Powered-By、补充 nosniff / Referrer-Policy 响应头；
 * 2. CORS 白名单 + MCP 端点的 Origin 强校验（非浏览器客户端无 Origin 时放行）；
 * 3. 请求体大小限制，超出返回 413；
 * 4. 非法 JSON 返回 JSON-RPC Parse error（-32700），而不是裸 500；
 * 5. 会话并发上限、空闲回收、优雅关闭。
 */
import 'dotenv/config';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Server as HttpServer } from 'node:http';
import express, {
  type Express,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import cors from 'cors';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { loadServerConfig, serverConfig, type ServerConfig } from './config.js';
import { createLogger, type Logger } from './logger.js';
import { createMcpServer } from './mcp-server-tools.js';
import { McpSessionManager, respondJsonRpcError, type ActiveSession } from './mcp/session-manager.js';
import { ShoppingService, shoppingService } from './services/inventory-service.js';

/** createApp 的依赖注入参数 */
export interface AppDependencies {
  /** 领域服务实例，测试可注入独立实例避免状态污染 */
  service?: ShoppingService;
  /** 服务端配置 */
  config?: ServerConfig;
  /** 日志器，测试可注入 silent 级别 */
  logger?: Logger;
  /** MCP 服务工厂，测试可注入桩实现 */
  createServer?: (service: ShoppingService) => McpServer;
}

/** createApp 的返回值 */
export interface CreatedApp {
  /** Express 应用实例 */
  app: Express;
  /** 活跃会话表（sessionId → 会话），只读用途 */
  sessions: Map<string, ActiveSession>;
  /** 会话管理器（测试可直接驱动空闲回收等能力） */
  sessionManager: McpSessionManager;
  /** 关闭全部会话（用于优雅关闭与测试清理） */
  closeAllSessions: () => Promise<number>;
  /** 实际生效的配置 */
  config: ServerConfig;
}

/**
 * 装配 Express 应用。
 *
 * 纯装配、不监听端口，因此测试可以直接把返回值当成普通中间件使用；
 * 依赖注入项全部可选，缺省时使用生产环境实现（全局配置 / 进程内单例服务 / 标准日志器）。
 *
 * 副作用：会创建 McpSessionManager，其构造函数会启动空闲会话清扫定时器
 * （内部已 unref，不会阻止进程退出），因此用完需要用 closeAllSessions() 或
 * sessionManager.stopSweeper() 释放。
 *
 * @param dependencies 依赖注入参数
 * @returns 应用实例、会话表、会话管理器、关闭函数与实际生效配置
 */
export function createApp(dependencies: AppDependencies = {}): CreatedApp {
  const config = dependencies.config ?? serverConfig;
  const service = dependencies.service ?? shoppingService;
  const logger = dependencies.logger ?? createLogger(config.logLevel);
  const createServer =
    dependencies.createServer ?? ((svc: ShoppingService) => createMcpServer(svc, config.serverInfo));

  const app = express();
  // 安全加固：隐藏 Express 指纹，降低被针对性扫描的风险
  app.disable('x-powered-by');

  // 会话管理器：负责传输层、会话生命周期与工具调用
  const sessionManager = new McpSessionManager({ config, logger, service, createServer });

  app.use(
    cors({
      origin: config.allowedOrigins,
      methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
      allowedHeaders: [
        'Content-Type',
        'Authorization',
        'Mcp-Session-Id',
        'MCP-Protocol-Version',
        'Last-Event-ID',
      ],
      // 浏览器端需要读取会话 ID，才能在同一次会话中继续发请求
      exposedHeaders: ['Mcp-Session-Id'],
    }),
  );

  // 基础安全响应头（无第三方依赖的轻量加固）
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  /** 健康检查端点：探活、基础监控与连接数观测 */
  app.get('/health', (_req: Request, res: Response) => {
    res.status(200).json({
      status: 'ok',
      version: config.serverInfo.version,
      name: config.serverInfo.name,
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
      // connections 为旧字段，保留以兼容既有监控；sessions 为新字段
      connections: sessionManager.size,
      sessions: sessionManager.size,
      transport: 'streamable-http',
      endpoint: config.mcpEndpoint,
    });
  });

  /**
   * MCP 端点 Origin 校验。
   *
   * CORS 只约束浏览器读取响应，无法阻止非浏览器客户端直接调用；
   * 因此在服务端再做一次白名单校验，防御 DNS rebinding / CSRF 类攻击。
   * 非浏览器客户端通常不发送 Origin，此时放行（与 MCP 官方实现一致）。
   */
  const enforceOrigin: RequestHandler = (req, res, next) => {
    const origin = req.headers.origin;
    if (!origin || config.allowedOrigins === '*' || config.allowedOrigins.includes(origin)) {
      next();
      return;
    }
    logger.warn(`拒绝来源不合法的 MCP 请求: ${origin}`);
    respondJsonRpcError(res, 403, -32000, '来源不被允许');
  };

  /**
   * MCP 请求体解析中间件。
   *
   * 只挂在 /mcp 端点，避免健康检查等接口无谓解析请求体；
   * 限制大小为 maxMessageBytes，超限由全局错误处理转为 413。
   */
  const jsonParser = express.json({
    limit: config.maxMessageBytes,
    type: ['application/json', 'application/*+json'],
  });

  /**
   * 统一的 MCP 请求处理器。
   *
   * 异步链路上任何未捕获异常都转交 next()，最终由全局错误中间件兜底，
   * 避免 Express 4 出现"未处理的 Promise rejection"导致进程退出。
   */
  const handleMcp = (req: Request, res: Response, next: NextFunction): void => {
    void sessionManager.handleRequest(req, res, req.body).catch(next);
  };

  // POST：JSON-RPC 消息入口（initialize 时创建会话，其余请求复用会话）
  app.post(config.mcpEndpoint, enforceOrigin, jsonParser, handleMcp);
  // GET：建立 SSE 流，接收服务端主动推送的消息
  app.get(config.mcpEndpoint, enforceOrigin, handleMcp);
  // DELETE：客户端主动终止会话，释放服务端资源
  app.delete(config.mcpEndpoint, enforceOrigin, handleMcp);

  /**
   * 关闭全部会话。
   *
   * @returns 实际关闭的会话数
   */
  const closeAllSessions = async (): Promise<number> => {
    sessionManager.stopSweeper();
    const closed = await sessionManager.closeAll('服务关闭');
    logger.info(closed === 0 ? '关闭所有会话: 当前无活跃会话' : `已关闭 ${closed} 个会话`);
    return closed;
  };

  // 兜底 404：统一 JSON 结构，便于前端与安全测试断言
  app.use((req: Request, res: Response) => {
    res.status(404).json({ error: '接口不存在', path: req.path });
  });

  // 全局错误处理：必须保留 4 个参数，Express 才会识别为错误中间件
  app.use((err: Error & { type?: string; status?: number }, req: Request, res: Response, _next: NextFunction) => {
    logger.error(`未处理的异常: ${req.method} ${req.path}`, err);

    if (res.headersSent) {
      // 响应已开始发送（如 SSE 流），只能直接结束，避免二次写头
      if (!res.writableEnded) res.end();
      return;
    }

    // body-parser 抛出的超限错误
    if (err.type === 'entity.too.large') {
      respondJsonRpcError(res, 413, -32000, '请求体过大');
      return;
    }
    // body-parser 抛出的 JSON 语法错误
    if (err.type === 'entity.parse.failed') {
      respondJsonRpcError(res, 400, -32700, '请求体不是合法 JSON');
      return;
    }

    respondJsonRpcError(res, 500, -32603, '服务器内部错误');
  });

  return {
    app,
    sessions: sessionManager.sessions,
    sessionManager,
    closeAllSessions,
    config,
  };
}

/** startServer 返回值 */
export interface StartedServer {
  /** 底层 HTTP Server，便于测试主动关闭 */
  server: HttpServer;
  /** 实际生效的配置 */
  config: ServerConfig;
  /** 关闭服务（含回收会话与定时器） */
  close: () => Promise<void>;
}

/**
 * 启动 HTTP 服务。
 *
 * 与 createApp 的分工：本函数负责"真正占用端口"以及进程级生命周期
 * （注册 SIGTERM / SIGINT 优雅关闭），因此只应在生产入口或集成测试中使用。
 *
 * @param options 端口/日志/服务的覆盖配置（测试中可传 0 使用随机端口）
 * @returns 底层 HTTP Server、实际生效配置、幂等的关闭函数
 * @throws 端口被占用、无权限等 listen 失败场景会 reject（调用方需捕获并退出非 0）
 */
export async function startServer(
  options: { config?: ServerConfig; logger?: Logger; service?: ShoppingService } = {},
): Promise<StartedServer> {
  const config = options.config ?? loadServerConfig();
  const logger = options.logger ?? createLogger(config.logLevel);
  const { app, closeAllSessions } = createApp({ config, logger, service: options.service });

  // 用 Promise 包一层，把 listen 的异步回调/错误事件统一成 await 语义
  const server = await new Promise<HttpServer>((resolve, reject) => {
    const httpServer = app.listen(config.port, () => resolve(httpServer));
    // 监听失败（如端口占用）时 reject，避免出现未处理的 'error' 事件
    httpServer.once('error', reject);
  });

  const address = server.address();
  // 配置端口为 0 时由系统分配随机端口，必须回读真实端口再打印，否则日志会误导排查方向
  const actualPort = typeof address === 'object' && address ? address.port : config.port;
  logger.info(`智能商城 MCP 服务器已启动: http://localhost:${actualPort}`);
  logger.info(`- MCP 端点（Streamable HTTP）: ${config.mcpEndpoint}`);
  logger.info(`- 健康检查端点: /health`);
  logger.info(`- 传输模式: ${config.enableJsonResponse ? 'JSON 响应' : 'SSE 流响应'}`);

  // 幂等关闭，供信号处理与测试共同使用
  // 用缓存的 Promise 做去重：并发调用 close() 时共享同一次关闭过程，
  // 避免 http server 被关闭两次抛 ERR_SERVER_NOT_RUNNING
  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closing) return closing;
    closing = (async () => {
      // 先回收会话再关端口：让客户端收到明确的会话结束，而不是连接被硬切断
      await closeAllSessions();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      logger.info('服务器已关闭');
    })();
    return closing;
  };

  /** 信号处理：先优雅关闭，再退出进程 */
  const shutdown = (signal: string): void => {
    logger.info(`接收到 ${signal} 信号，准备关闭`);
    void close()
      .then(() => process.exit(0))
      .catch((error: unknown) => {
        logger.error('优雅关闭失败', error);
        process.exit(1);
      });
  };
  // 使用 once 而非 on：收到一次终止信号后即进入关闭流程，重复信号不应触发二次关闭
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));

  return { server, config, close };
}

/**
 * 判断当前模块是否被"直接运行"。
 *
 * - npm run dev（tsx src/app.ts）→ true，自动启动服务；
 * - 被测试 import（vitest）→ false，不启动服务。
 */
const entryFile = process.argv[1];
const isDirectRun = Boolean(entryFile) && pathToFileURL(path.resolve(entryFile!)).href === import.meta.url;

if (isDirectRun) {
  startServer().catch((error: unknown) => {
    // 启动阶段的异常（如端口占用）必须显式输出并退出非 0，便于 CI 感知
    console.error('服务启动失败:', error);
    process.exit(1);
  });
}
