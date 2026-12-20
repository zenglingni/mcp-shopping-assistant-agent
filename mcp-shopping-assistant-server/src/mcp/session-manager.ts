/**
 * Streamable HTTP 会话管理器。
 *
 * 职责（把协议细节与 Express 路由解耦，便于单独测试）：
 * 1. 为每个 MCP 会话创建独立的传输层实例与独立的 McpServer 实例；
 * 2. 维护 sessionId → 会话 的映射，处理 POST / GET / DELETE 三类请求；
 * 3. 提供空闲会话回收、并发上限保护与优雅关闭能力；
 * 4. 统一输出符合 JSON-RPC 2.0 的错误体，避免进程崩溃或泄露堆栈。
 *
 * 为什么每个会话要独立 McpServer：
 * MCP SDK 的 Protocol.connect() 内部只保存"最后一个 transport"，复用同一个
 * McpServer 实例会让多个客户端的消息互相串台（历史缺陷 D-02）。
 * 独立实例 + 共享领域服务，可同时保证"会话隔离"与"业务数据一致"。
 */
import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { ServerConfig } from '../config.js';
import type { Logger } from '../logger.js';
import type { ShoppingService } from '../services/inventory-service.js';

/** 一条活跃的 Streamable HTTP 会话 */
export interface ActiveSession {
  /** 会话 ID（由传输层生成，响应头 Mcp-Session-Id 返回给客户端） */
  id: string;
  /** MCP 传输层实现 */
  transport: StreamableHTTPServerTransport;
  /** 该会话专属的 MCP 服务实例 */
  server: McpServer;
  /** 最近一次请求时间（用于空闲回收） */
  lastActivityAt: number;
  /** 是否已释放，避免重复关闭 */
  closed: boolean;
}

/** 会话管理器依赖 */
export interface SessionManagerOptions {
  /** 实际生效的配置 */
  config: ServerConfig;
  /** 日志器 */
  logger: Logger;
  /** 领域服务（多个会话共享，保证业务数据一致） */
  service: ShoppingService;
  /** MCP 服务工厂，测试可注入桩实现 */
  createServer: (service: ShoppingService) => McpServer;
}

/**
 * 输出 JSON-RPC 2.0 格式的错误响应。
 *
 * 说明：MCP 传输层的错误同样遵循 JSON-RPC 2.0 结构；
 * 这里同时保留 HTTP 状态码语义，便于网关、监控与安全测试断言。
 *
 * 错误码约定：-32700 解析失败 / -32600 请求非法 / -32603 内部错误 /
 * -32000 ~ -32001 本项目自定义（来源拦截、会话不存在）。
 *
 * @param res Express 响应对象
 * @param status HTTP 状态码
 * @param code JSON-RPC 错误码
 * @param message 面向调用方的错误文案（不包含堆栈）
 */
export function respondJsonRpcError(
  res: Response,
  status: number,
  code: number,
  message: string,
): void {
  if (res.headersSent || res.writableEnded) {
    // 响应已开始（例如 SSE 流已建立），只能结束，避免二次写头
    if (!res.writableEnded) res.end();
    return;
  }
  res.status(status).json({
    jsonrpc: '2.0',
    error: { code, message },
    id: null,
  });
}

/**
 * 判断请求体是否为 initialize 请求。
 *
 * MCP 2025-03-26 规范已移除 JSON-RPC 批量请求，这里仅做单对象判断；
 * 额外兼容数组形式，避免旧客户端直接收到难以理解的 400。
 *
 * @param body express.json() 解析后的请求体
 */
export function isInitializeBody(body: unknown): boolean {
  if (isInitializeRequest(body)) return true;
  return Array.isArray(body) && body.length === 1 && isInitializeRequest(body[0]);
}

/**
 * Streamable HTTP 会话管理器。
 *
 * 并发说明：Node 单线程 + 会话表为内存 Map，所有操作天然串行，
 * 因此无需加锁；需要保证的是"任何异常都不能逃逸出 handleRequest"，
 * 否则会让单个坏请求影响整个进程。
 */
export class McpSessionManager {
  /** 活跃会话表：sessionId → 会话（对外只读用途，写操作统一走内部方法） */
  readonly sessions = new Map<string, ActiveSession>();

  private readonly config: ServerConfig;

  private readonly logger: Logger;

  private readonly service: ShoppingService;

  private readonly createServer: (service: ShoppingService) => McpServer;

  /** 空闲会话清扫定时器 */
  private sweeper: NodeJS.Timeout | undefined;

  constructor(options: SessionManagerOptions) {
    this.config = options.config;
    this.logger = options.logger;
    this.service = options.service;
    this.createServer = options.createServer;
    this.startSweeper();
  }

  /** 当前活跃会话数 */
  get size(): number {
    return this.sessions.size;
  }

  /**
   * 处理一条 MCP HTTP 请求。
   *
   * 分流规则（与 MCP Streamable HTTP 规范一致）：
   * - 携带 Mcp-Session-Id：校验会话 → 交给该会话的传输层处理；
   * - 未携带会话且是 POST + initialize：新建会话并处理；
   * - 未携带会话的其他请求：400（缺少会话头）；
   * - 会话不存在：404（客户端应重新 initialize）。
   *
   * 所有分支都在 try 内，任何未预期异常都会被转成 500 JSON-RPC 错误，
   * 保证"单个请求出错"不会演变成进程级未捕获异常。
   *
   * @param req Express 请求
   * @param res Express 响应
   * @param parsedBody 已由 express.json() 解析的请求体
   */
  async handleRequest(req: Request, res: Response, parsedBody?: unknown): Promise<void> {
    // 请求头可能是数组形式（重复发送），只接受单一字符串并去掉首尾空白
    const rawSessionId = req.headers['mcp-session-id'];
    const sessionId = typeof rawSessionId === 'string' ? rawSessionId.trim() : '';

    try {
      // 分支一：已有会话，直接复用对应传输层
      if (sessionId !== '') {
        const session = this.sessions.get(sessionId);
        if (!session) {
          this.logger.warn(`收到未知会话请求: ${sessionId}`);
          respondJsonRpcError(res, 404, -32001, '会话不存在或已过期，请重新 initialize');
          return;
        }

        // 每次命中会话都刷新活跃时间，否则长连接客户端也会被空闲回收误杀
        session.lastActivityAt = Date.now();
        await session.transport.handleRequest(req, res, parsedBody);
        return;
      }

      // 分支二：无会话，仅允许 POST + initialize 建立新会话
      // GET 不带会话意味着"订阅一条不存在的流"，DELETE 不带会话则无对象可删，都直接拒绝
      if (req.method !== 'POST') {
        respondJsonRpcError(res, 400, -32000, '缺少 Mcp-Session-Id 请求头');
        return;
      }
      if (!isInitializeBody(parsedBody)) {
        respondJsonRpcError(res, 400, -32600, '首个请求必须是 initialize');
        return;
      }
      // 上限检查放在创建之前：先建后拒会白白消耗一个 McpServer 实例并可能泄漏
      if (this.sessions.size >= this.config.maxSessions) {
        this.logger.warn(`会话数达到上限 ${this.config.maxSessions}，拒绝新的 initialize 请求`);
        respondJsonRpcError(res, 503, -32000, '服务端会话数已达上限，请稍后重试');
        return;
      }

      const session = await this.createSession();
      try {
        await session.transport.handleRequest(req, res, parsedBody);
      } finally {
        // 初始化失败（如 Accept 头不合法）时不会触发 onsessioninitialized，
        // 此时必须主动释放，避免残留的 McpServer 实例造成内存泄漏。
        if (!session.transport.sessionId) {
          await this.disposeSession(session, '初始化失败');
        }
      }
    } catch (error) {
      // 兜底：记录完整异常便于排查，但只把稳定的错误文案返回给客户端
      this.logger.error(`MCP 请求处理失败: ${req.method} ${req.originalUrl}`, error);
      respondJsonRpcError(res, 500, -32603, '服务器内部错误');
    }
  }

  /**
   * 创建一个新会话。
   *
   * 注意：传输层实例必须先 connect，再处理 HTTP 请求；
   * sessionId 在 initialize 请求被传输层处理时才生成。
   *
   * @returns 已 connect 但尚未登记的会话；真正的登记发生在 onsessioninitialized 回调中
   */
  private async createSession(): Promise<ActiveSession> {
    // 每个会话独立 McpServer 实例（会话隔离），但共享同一个领域服务（数据一致）
    const sessionServer = this.createServer(this.service);
    const session: ActiveSession = {
      id: '',
      // 先占位，构造传输层后再回填
      // 之所以必须占位：回调闭包捕获的是 session 对象本身，需要它先存在才能回填 id
      transport: undefined as unknown as StreamableHTTPServerTransport,
      server: sessionServer,
      lastActivityAt: Date.now(),
      closed: false,
    };

    const transport = new StreamableHTTPServerTransport({
      // 有状态模式：由服务端生成会话 ID
      sessionIdGenerator: () => randomUUID(),
      // 会话建立后登记到会话表（此时才能拿到 sessionId）
      onsessioninitialized: (id: string) => {
        session.id = id;
        this.sessions.set(id, session);
        this.logger.info(`MCP 会话已建立: ${id}（当前 ${this.sessions.size} 个）`);
      },
      // DELETE /mcp 主动结束会话时触发
      onsessionclosed: (id: string) => {
        this.logger.info(`MCP 会话已由客户端关闭: ${id}`);
        this.forgetSession(id);
      },
      // 工具结果编码方式：false → SSE 流（规范默认），true → 单个 JSON
      enableJsonResponse: this.config.enableJsonResponse,
      // SSE 流保活，避免反向代理因空闲断开长耗时工具调用
      keepAliveMs: this.config.keepAliveIntervalMs,
      // 传输层自身的请求体上限（与 express.json 限制保持一致）
      maxRequestBodySize: this.config.maxMessageBytes,
    });

    transport.onerror = (error: Error) => {
      this.logger.warn(`MCP 传输层错误: ${session.id || '(未初始化)'}`, error);
    };
    // 连接关闭（客户端断开、DELETE、空闲回收）时统一清理
    // 这里只删除映射而不重复 close：传输层已经处于关闭状态，再关会报错
    transport.onclose = () => {
      if (session.id !== '') {
        this.logger.info(`MCP 会话连接关闭: ${session.id}`);
        this.forgetSession(session.id);
      }
    };

    session.transport = transport;
    // connect 会把 McpServer 的协议处理挂到该传输层上，之后才能处理 HTTP 请求
    await sessionServer.connect(transport);
    return session;
  }

  /**
   * 从会话表移除（仅移除映射，不重复关闭传输层）。
   *
   * @param sessionId 会话 ID
   */
  private forgetSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  /**
   * 释放会话资源（幂等）。
   *
   * Close 顺序：先关闭 McpServer（内部会关闭传输层），再兜底关闭传输层。
   * 任何一步失败都只记录日志，不影响其他会话。
   *
   * @param session 会话对象
   * @param reason 关闭原因（用于日志排查）
   */
  private async disposeSession(session: ActiveSession, reason: string): Promise<void> {
    // closed 标记保证幂等：空闲清扫、客户端 DELETE、服务关闭可能先后触发同一次释放
    if (session.closed) return;
    session.closed = true;
    // 未完成 initialize 的会话（id 为空）从未登记进会话表，无需删除
    if (session.id !== '') this.sessions.delete(session.id);

    try {
      await session.server.close();
    } catch (error) {
      this.logger.warn(`关闭 MCP 服务实例失败（${reason}）: ${session.id || '(未初始化)'}`, error);
    }

    try {
      await session.transport.close();
    } catch (error) {
      this.logger.warn(`关闭 MCP 传输层失败（${reason}）: ${session.id || '(未初始化)'}`, error);
    }
  }

  /**
   * 清扫空闲会话。
   *
   * 独立成公开方法，测试可注入 `now` 精确验证边界，不依赖真实定时器。
   *
   * @param now 当前时间戳（默认 Date.now()）
   * @returns 本次回收的会话数
   */
  async sweepIdleSessions(now: number = Date.now()): Promise<number> {
    // 先快照再遍历：disposeSession 会删除 sessions 中的条目，
    // 直接在 Map 迭代过程中删除容易产生难以预期的遍历行为
    const expired = [...this.sessions.values()].filter(
      // 用 >= 而非 >：恰好到达超时时刻也应回收，边界行为更直观、便于测试断言
      (session) => now - session.lastActivityAt >= this.config.sessionIdleTimeoutMs,
    );

    for (const session of expired) {
      await this.disposeSession(session, '空闲超时');
    }
    if (expired.length > 0) {
      this.logger.info(`已回收 ${expired.length} 个空闲会话`);
    }
    return expired.length;
  }

  /**
   * 关闭全部会话（优雅关闭 / 测试清理）。
   *
   * @param reason 关闭原因
   * @returns 关闭的会话数
   */
  async closeAll(reason = '服务关闭'): Promise<number> {
    // 同样先快照：disposeSession 内部会删除映射，快照可保证每个会话恰好被处理一次
    const all = [...this.sessions.values()];
    for (const session of all) {
      await this.disposeSession(session, reason);
    }
    // 兜底清理：个别会话可能因未登记（id 为空）而未被 disposeSession 删除
    this.sessions.clear();
    return all.length;
  }

  /** 停止空闲清扫定时器（不关闭会话） */
  stopSweeper(): void {
    if (this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = undefined;
    }
  }

  /**
   * 启动空闲会话清扫定时器。
   *
   * 间隔取"空闲超时的一半"并夹在 1s ~ 60s 之间：
   * - 太频繁会浪费 CPU；
   * - 太稀疏会让超时会话长时间占用内存。
   * 定时器调用 unref()，保证单测进程不会被定时器挂住。
   */
  private startSweeper(): void {
    const interval = Math.min(
      60_000,
      Math.max(1_000, Math.floor(this.config.sessionIdleTimeoutMs / 2)),
    );
    this.sweeper = setInterval(() => {
      void this.sweepIdleSessions().catch((error: unknown) => {
        this.logger.warn('空闲会话清扫失败', error);
      });
    }, interval);
    this.sweeper.unref?.();
  }
}
