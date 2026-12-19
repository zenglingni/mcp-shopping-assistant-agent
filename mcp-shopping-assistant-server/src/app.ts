/**
 * 智能商城 MCP SSE 服务端（应用装配层）。
 *
 * 架构说明：
 * - createApp()：纯装配函数，返回 Express 应用与连接表，不监听端口，便于集成测试；
 * - startServer()：真正监听端口并注册优雅关闭，供生产/开发启动使用；
 * - 模块底部通过 isDirectRun 判断，仅当"直接运行本文件"（npm run dev）时才启动服务，
 *   被测试 import 时不会意外占用端口。
 *
 * 历史缺陷修复：
 * 1. /messages 在缺少 sessionId 时返回 500 + 误导性的"没有活跃的SSE连接"，
 *    现区分 400（参数缺失）与 404（会话不存在），语义更准确；
 * 2. 原实现按 sessionId 查找失败后仍可能取到 undefined 并抛错，现显式判空；
 * 3. 增加请求体大小限制（默认 1MB），防止超大报文打爆内存；
 * 4. 每个 SSE 连接创建独立的 McpServer 实例，修复多客户端消息串台问题；
 * 5. 心跳定时器调用 unref()，避免测试进程因定时器无法退出；
 * 6. 优雅关闭时先通知客户端（server_shutdown 事件）再关闭连接，减少客户端重连抖动。
 */
import 'dotenv/config';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Server as HttpServer } from 'node:http';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { loadServerConfig, serverConfig, type ServerConfig } from './config.js';
import { createLogger, type Logger } from './logger.js';
import { createMcpServer } from './mcp-server-tools.js';
import { ShoppingService, shoppingService } from './services/inventory-service.js';

/** 一条活跃的 SSE 会话 */
export interface ActiveSession {
  /** MCP 传输层实现 */
  transport: SSEServerTransport;
  /** 该会话专属的 MCP 服务实例 */
  server: McpServer;
  /** 底层 HTTP 响应对象，用于发送关闭事件 */
  res: Response;
}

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
  /** 活跃的 SSE 会话表（sessionId → 会话） */
  sessions: Map<string, ActiveSession>;
  /** 关闭全部会话（用于优雅关闭与测试清理） */
  closeAllSessions: () => Promise<void>;
  /** 实际生效的配置 */
  config: ServerConfig;
}

/**
 * 装配 Express 应用。
 *
 * @param dependencies 依赖注入参数
 */
export function createApp(dependencies: AppDependencies = {}): CreatedApp {
  const config = dependencies.config ?? serverConfig;
  const service = dependencies.service ?? shoppingService;
  const logger = dependencies.logger ?? createLogger(config.logLevel);
  const createServer = dependencies.createServer ?? ((svc: ShoppingService) => createMcpServer(svc, config.serverInfo));

  const app = express();
  // 安全加固：隐藏 Express 指纹，降低被针对性扫描的风险
  app.disable('x-powered-by');

  app.use(
    cors({
      origin: config.allowedOrigins,
      methods: ['GET', 'POST'],
      allowedHeaders: ['Content-Type', 'Authorization'],
    }),
  );

  /** 活跃连接表：sessionId → 会话 */
  const sessions = new Map<string, ActiveSession>();

  /** 健康检查端点：用于探活与基础监控 */
  app.get('/health', (_req: Request, res: Response) => {
    res.status(200).json({
      status: 'ok',
      version: config.serverInfo.version,
      name: config.serverInfo.name,
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
      connections: sessions.size,
    });
  });

  /**
   * SSE 连接建立端点。
   *
   * 每个连接都会：
   * 1. 新建 SSEServerTransport（原生的 sessionId 由 SDK 生成）；
   * 2. 新建独立的 McpServer 实例（共享同一个 ShoppingService）；
   * 3. 建立心跳，防止中间代理因空闲超时断开连接。
   */
  app.get('/sse', async (req: Request, res: Response) => {
    // 传输层会把 POST 消息回传到 /messages，并自动携带 sessionId 查询参数
    const transport = new SSEServerTransport('/messages', res);
    const sessionId = transport.sessionId;
    const sessionServer = createServer(service);

    sessions.set(sessionId, { transport, server: sessionServer, res });
    logger.info(`新的 SSE 连接建立: ${sessionId}`);

    /** 幂等清理：连接关闭时释放定时器、会话表与 MCP 服务实例 */
    let cleanedUp = false;
    const cleanup = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (heartbeat) clearInterval(heartbeat);
      sessions.delete(sessionId);
      // close() 失败不应影响进程，仅记录日志
      void sessionServer.close().catch((error: unknown) => {
        logger.warn(`关闭 MCP 服务实例失败: ${sessionId}`, error);
      });
    };

    /** SSE 心跳定时器，在连接关闭时清理 */
    let heartbeat: NodeJS.Timeout | undefined = setInterval(() => {
      if (res.writableEnded) return;
      res.write(': keep-alive\n\n');
    }, config.heartbeatIntervalMs);
    // 关键：unref 后定时器不会阻止 Node 进程退出（单测直接结束也不会挂起）
    heartbeat.unref?.();

    // 'close' 在客户端断开或服务端主动结束后都会触发
    res.on('close', () => {
      logger.info(`SSE 连接关闭: ${sessionId}`);
      cleanup();
    });

    try {
      await sessionServer.connect(transport);
      logger.info(`MCP 服务实例已连接: ${sessionId}`);
    } catch (error) {
      logger.error(`MCP 连接建立失败: ${sessionId}`, error);
      cleanup();
      if (!res.headersSent) {
        res.status(500).json({ error: 'SSE 连接建立失败' });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  /**
   * 接收客户端消息的端点。
   *
   * 校验顺序：请求体大小 → sessionId 是否存在 → 会话是否有效 → 交给传输层处理。
   */
  app.post('/messages', async (req: Request, res: Response, next: NextFunction) => {
    try {
      // 第一道防线：拦截超大报文（Content-Length 由客户端声明）
      const declaredLength = Number(req.headers['content-length'] ?? 0);
      if (Number.isFinite(declaredLength) && declaredLength > config.maxMessageBytes) {
        res.status(413).json({ error: '请求体过大', maxBytes: config.maxMessageBytes });
        return;
      }

      const rawSessionId = req.query.sessionId;
      const sessionId = typeof rawSessionId === 'string' ? rawSessionId.trim() : '';
      if (!sessionId) {
        res.status(400).json({ error: '缺少 sessionId 参数' });
        return;
      }

      const session = sessions.get(sessionId);
      if (!session) {
        res.status(404).json({ error: '会话不存在或已断开', sessionId });
        return;
      }

      logger.debug(`收到客户端消息: ${sessionId}`);
      // 注意：不注册 express.json()，传输层需要读取原始请求流自行解析
      await session.transport.handlePostMessage(req, res);
    } catch (error) {
      next(error);
    }
  });

  /**
   * 关闭全部会话。
   *
   * 先尽力通知客户端（server_shutdown），再关闭传输层与响应流。
   */
  const closeAllSessions = async (): Promise<void> => {
    if (sessions.size === 0) {
      logger.info('关闭所有连接: 当前无活跃连接');
      return;
    }
    logger.info(`关闭所有连接 (${sessions.size}个)`);

    for (const [sessionId, session] of sessions.entries()) {
      try {
        if (!session.res.writableEnded) {
          session.res.write('event: server_shutdown\ndata: {"reason":"Server is shutting down"}\n\n');
        }
        await session.transport.close();
        if (!session.res.writableEnded) session.res.end();
        logger.info(`已关闭连接: ${sessionId}`);
      } catch (error) {
        logger.error(`关闭连接失败: ${sessionId}`, error);
      }
    }
    sessions.clear();
  };

  // 兜底 404：统一 JSON 结构，便于前端与安全测试断言
  app.use((req: Request, res: Response) => {
    res.status(404).json({ error: '接口不存在', path: req.path });
  });

  // 全局错误处理：必须保留 4 个参数，Express 才会识别为错误中间件
  app.use((err: Error, req: Request, res: Response, _next: NextFunction) => {
    logger.error(`未处理的异常: ${req.method} ${req.path}`, err);
    if (res.headersSent) {
      // 响应已开始发送（如 SSE 流），只能直接结束，避免二次写头
      if (!res.writableEnded) res.end();
      return;
    }
    res.status(500).json({ error: '服务器内部错误' });
  });

  return { app, sessions, closeAllSessions, config };
}

/** startServer 返回值 */
export interface StartedServer {
  /** 底层 HTTP Server，便于测试主动关闭 */
  server: HttpServer;
  /** 实际生效的配置 */
  config: ServerConfig;
  /** 关闭服务（含清理会话与定时器） */
  close: () => Promise<void>;
}

/**
 * 启动 HTTP 服务。
 *
 * @param options 端口/日志/服务的覆盖配置（测试中可传 0 使用随机端口）
 */
export async function startServer(
  options: { config?: ServerConfig; logger?: Logger; service?: ShoppingService } = {},
): Promise<StartedServer> {
  const config = options.config ?? loadServerConfig();
  const logger = options.logger ?? createLogger(config.logLevel);
  const { app, closeAllSessions } = createApp({ config, logger, service: options.service });

  const server = await new Promise<HttpServer>((resolve, reject) => {
    const httpServer = app.listen(config.port, () => resolve(httpServer));
    // 监听失败（如端口占用）时 reject，避免出现未处理的 'error' 事件
    httpServer.once('error', reject);
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : config.port;
  logger.info(`智能商城 MCP SSE 服务器已启动: http://localhost:${actualPort}`);
  logger.info(`- SSE 连接端点: /sse`);
  logger.info(`- 消息处理端点: /messages`);
  logger.info(`- 健康检查端点: /health`);

  // 幂等关闭，供信号处理与测试共同使用
  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closing) return closing;
    closing = (async () => {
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
