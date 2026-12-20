/**
 * MCP Streamable HTTP 客户端传输层（自主实现）。
 *
 * 为什么不用 SDK 自带的 StreamableHTTPClientTransport：
 * 本项目需要把"流式解析、分块处理、连接复用、中断取消、背压控制、超时重试"
 * 做成可观测、可配置、可单测的能力，因此在本模块中直接基于 Node.js 的
 * http/https 模块实现传输层，再把消息交给 SDK 的 Client/Protocol 处理
 * JSON-RPC 语义（initialize、tools/list、tools/call 等）。
 *
 * 协议遵循（MCP 2025-03-26 Streamable HTTP）：
 * - POST /mcp：客户端发送 JSON-RPC 消息，响应可能是
 *   · application/json：单条或批量 JSON-RPC 消息；
 *   · text/event-stream：SSE 流，逐个推送 JSON-RPC 消息；
 *   · 202 Accepted：通知类消息已被接收（无响应体）。
 * - GET /mcp：建立独立 SSE 流，接收服务端主动推送（请求/通知）。
 * - DELETE /mcp：客户端主动结束会话。
 * - 会话通过 Mcp-Session-Id 头传递；initialize 响应头中返回。
 * - 会话建立后，后续请求携带 MCP-Protocol-Version 头。
 *
 * 核心特性实现说明：
 * 1. 流式与分块：使用 IncomingMessage 的 data 事件 + 自研 SseParser 增量解析，
 *    支持任意粒度的 chunk（含半行、半事件、UTF-8 多字节被切断）。
 * 2. 连接复用：每个传输实例持有 keep-alive 的 http/https Agent，
 *    多次 POST 与 GET 重连复用底层 TCP 连接，减少握手开销。
 * 3. 中断取消：每条请求有独立 AbortController；收到 notifications/cancelled
 *    时销毁对应 HTTP 请求，真正中断网络传输，而不仅是丢弃结果。
 * 4. 背压控制：解析出的消息进入有界队列；当队列达到高水位时暂停源流（res.pause()），
 *    消费到低水位后恢复（res.resume()），避免慢消费者导致内存无限增长。
 * 5. 超时与重试：POST 有请求级超时；initialize 与 GET 流支持指数退避 + 抖动重试；
 *    业务工具调用默认不自动重试（防止重复下单），需显式开启。
 */
import http, { type ClientRequest, type IncomingMessage } from 'node:http';
import https from 'node:https';
import type { JSONRPCMessage, MessageExtraInfo, RequestId } from '@modelcontextprotocol/sdk/types.js';
import type { Transport, TransportSendOptions } from '@modelcontextprotocol/sdk/shared/transport.js';
import { silentLogger, type Logger } from '../logger.js';

/** 默认单次 HTTP 请求超时：60 秒 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

/** 默认 TCP 建连超时：10 秒 */
export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

/** 默认最大重试次数（initialize / GET 流） */
export const DEFAULT_MAX_RETRIES = 2;

/** 默认重试基础退避时间：500ms */
export const DEFAULT_RETRY_BASE_DELAY_MS = 500;

/** 默认最大重试退避时间：10 秒 */
export const DEFAULT_RETRY_MAX_DELAY_MS = 10_000;

/** 默认单个 SSE 事件最大字节数：4MB（防止异常服务端打爆内存） */
export const DEFAULT_MAX_EVENT_BYTES = 4 * 1024 * 1024;

/** 默认背压队列高水位 */
export const DEFAULT_HIGH_WATER_MARK = 256;

/** 默认连接池参数 */
export const DEFAULT_KEEP_ALIVE_MAX_SOCKETS = 8;
export const DEFAULT_KEEP_ALIVE_MAX_FREE_SOCKETS = 4;

/** 可重试的网络错误码（请求可能尚未被服务端处理） */
const RETRYABLE_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

/** 可重试的 HTTP 状态码（限流 / 网关类瞬时错误） */
const RETRYABLE_STATUS_CODES = new Set([429, 502, 503, 504]);

/** 传输层错误基类：携带 HTTP 状态码与响应体，便于上层分流处理 */
export class StreamableHttpError extends Error {
  /** 服务端建议的重试等待时间（来自 Retry-After，毫秒） */
  retryAfterMs?: number;

  constructor(
    message: string,
    /** HTTP 状态码（网络层错误时为 undefined） */
    public readonly statusCode?: number,
    /** 服务端响应体片段（最多 2KB，避免日志膨胀） */
    public readonly responseBody?: string,
    /** Node 网络错误码（如 ECONNRESET） */
    public readonly code?: string,
  ) {
    super(message);
    this.name = 'StreamableHttpError';
  }
}

/** 请求超时错误 */
export class StreamableHttpTimeoutError extends StreamableHttpError {
  constructor(message: string) {
    super(message);
    this.name = 'StreamableHttpTimeoutError';
  }
}

/** 会话失效错误：服务端返回 404，客户端应重新 initialize */
export class SessionExpiredError extends StreamableHttpError {
  constructor(message = 'MCP 会话不存在或已过期') {
    super(message, 404);
    this.name = 'SessionExpiredError';
  }
}

/** 创建取消类错误（与 SDK 的 AbortError 语义保持一致） */
export function createAbortError(message = '请求已取消'): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

/** 判断是否为取消错误 */
export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

/** 把未知异常归一化为 Error */
function toError(value: unknown): Error {
  if (value instanceof Error) return value;
  return new Error(String(value));
}

/** 解析 Retry-After 响应头（支持秒数与 HTTP 日期两种格式） */
export function parseRetryAfter(raw: string | string[] | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined) return undefined;

  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;

  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return undefined;
}

/** 传输层配置 */
export interface StreamableHttpTransportOptions {
  /** MCP 端点地址，例如 http://localhost:8083/mcp */
  url: URL;
  /** 单次 POST 请求超时（毫秒），默认 60s */
  requestTimeoutMs?: number;
  /** TCP 建连超时（毫秒），默认 10s */
  connectTimeoutMs?: number;
  /** 最大重试次数（仅 initialize 与 GET 流），默认 2 */
  maxRetries?: number;
  /** 重试基础退避（毫秒），默认 500 */
  retryBaseDelayMs?: number;
  /** 重试最大退避（毫秒），默认 10s */
  retryMaxDelayMs?: number;
  /**
   * 是否允许对非 initialize 的 POST 做网络层重试。
   *
   * 默认 false：工具调用（尤其 purchase）不具备幂等性，自动重试可能造成重复下单。
   * 仅在业务确认幂等时开启。
   */
  retryPostRequests?: boolean;
  /** 单个 SSE 事件最大字节数，默认 4MB */
  maxEventBytes?: number;
  /** 响应体（非流式）最大字节数，默认 8MB */
  maxResponseBytes?: number;
  /** 背压队列高水位，默认 256 */
  highWaterMark?: number;
  /** SSE 流空闲超时（毫秒），0 表示关闭，默认 0 */
  streamIdleTimeoutMs?: number;
  /** keep-alive 连接池最大连接数，默认 8 */
  keepAliveMaxSockets?: number;
  /** keep-alive 空闲连接数，默认 4 */
  keepAliveMaxFreeSockets?: number;
  /** 额外请求头（如 Authorization） */
  headers?: Record<string, string>;
  /** 退避抖动比例（0~1），默认 0.2；测试可设为 0 获得确定性 */
  retryJitterRatio?: number;
  /** 随机数注入（测试用） */
  random?: () => number;
  /** 日志器 */
  logger?: Logger;
}

/** 归一化后的配置（内部使用，所有字段必有值） */
interface ResolvedOptions {
  requestTimeoutMs: number;
  connectTimeoutMs: number;
  maxRetries: number;
  retryBaseDelayMs: number;
  retryMaxDelayMs: number;
  retryPostRequests: boolean;
  maxEventBytes: number;
  maxResponseBytes: number;
  highWaterMark: number;
  streamIdleTimeoutMs: number;
  keepAliveMaxSockets: number;
  keepAliveMaxFreeSockets: number;
  headers: Record<string, string>;
  retryJitterRatio: number;
  random: () => number;
}

/** SSE 事件结构 */
export interface SseEvent {
  /** 事件名，默认 message */
  event: string;
  /** data 字段拼接后的内容（多行以 \n 连接） */
  data: string;
  /** 事件 ID（用于断线续传 Last-Event-ID） */
  id?: string;
  /** 服务端建议的重连间隔（毫秒） */
  retry?: number;
}

/** SSE 解析错误（事件超过上限、JSON 非法等） */
export class SseParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SseParseError';
  }
}

/**
 * 增量 SSE 解析器。
 *
 * 设计思路：
 * - 网络层每次给到的 chunk 边界不可控，可能在任意位置切断（甚至切断 UTF-8 字节，
 *   该问题由 IncomingMessage.setEncoding('utf8') 的 StringDecoder 负责解决）；
 * - 解析器内部维护 buffer，按行处理，只有遇到空行才认为一个事件结束；
 * - 支持 CRLF / LF / CR 三种换行，忽略注释行（以 ":" 开头）；
 * - 支持 data 多行拼接、event / id / retry 字段；
 * - 单事件超过 maxEventBytes 时抛错，防止恶意服务端造成内存放大。
 *
 * 注意事项：flush() 用于流结束时处理"没有以空行结尾"的最后一个事件。
 */
export class SseParser {
  private buffer = '';

  private eventName = '';

  private dataLines: string[] = [];

  private eventId: string | undefined;

  private retryMs: number | undefined;

  private bufferedBytes = 0;

  private eventBytes = 0;

  constructor(private readonly maxEventBytes: number = DEFAULT_MAX_EVENT_BYTES) {}

  /**
   * 喂入一段文本，返回本次解析完成的事件列表。
   *
   * @param chunk 文本分片（已按 UTF-8 解码）
   */
  feed(chunk: string): SseEvent[] {
    this.buffer += chunk;
    this.bufferedBytes += Buffer.byteLength(chunk, 'utf8');
    this.assertWithinLimit();

    const events: SseEvent[] = [];
    let terminator = this.findTerminator();

    while (terminator) {
      // 取出完整一行（不含换行符），同时正确跳过 CRLF 的两个字符
      let line = this.buffer.slice(0, terminator.index);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      this.buffer = this.buffer.slice(terminator.index + terminator.length);
      this.bufferedBytes = Buffer.byteLength(this.buffer, 'utf8');

      const event = this.consumeLine(line);
      if (event) events.push(event);

      terminator = this.findTerminator();
    }

    return events;
  }

  /** 流结束时冲刷最后一个未以空行结束的事件 */
  flush(): SseEvent[] {
    const events: SseEvent[] = [];
    if (this.buffer.length > 0) {
      let line = this.buffer;
      if (line.endsWith('\r')) line = line.slice(0, -1);
      this.buffer = '';
      this.bufferedBytes = 0;
      const event = this.consumeLine(line);
      if (event) events.push(event);
    }
    const event = this.dispatchEvent();
    if (event) events.push(event);
    return events;
  }

  /** 重置解析器状态 */
  reset(): void {
    this.buffer = '';
    this.eventName = '';
    this.dataLines = [];
    this.eventId = undefined;
    this.retryMs = undefined;
    this.bufferedBytes = 0;
    this.eventBytes = 0;
  }

  /**
   * 查找下一个行结束符。
   *
   * 兼容三种换行：
   * - \r\n：长度 2；
   * - \n：长度 1；
   * - 单独的 \r：长度 1。
   *
   * 注意：若先找到 \n，需要检查前一个字符是否为 \r（避免把 CRLF 拆成两行，
   * 否则会产生一个多余的空行并提前结束事件）。
   */
  private findTerminator(): { index: number; length: number } | undefined {
    const lf = this.buffer.indexOf('\n');
    if (lf >= 0) {
      // \r\n 时把 \r 一起吞掉，index 指向 \r
      if (lf > 0 && this.buffer[lf - 1] === '\r') return { index: lf - 1, length: 2 };
      return { index: lf, length: 1 };
    }
    const cr = this.buffer.indexOf('\r');
    if (cr >= 0) return { index: cr, length: 1 };
    return undefined;
  }

  /**
   * 处理一行 SSE 文本。
   *
   * @returns 若该行触发事件结束，返回解析出的事件
   */
  private consumeLine(line: string): SseEvent | null {
    // 空行：事件结束
    if (line === '') return this.dispatchEvent();

    // 注释行（心跳常用 ": keep-alive"）
    if (line.startsWith(':')) return null;

    const separator = line.indexOf(':');
    const field = separator < 0 ? line : line.slice(0, separator);
    let value = separator < 0 ? '' : line.slice(separator + 1);
    // 规范：冒号后若有一个空格则去掉
    if (value.startsWith(' ')) value = value.slice(1);

    switch (field) {
      case 'data':
        this.dataLines.push(value);
        this.eventBytes += Buffer.byteLength(value, 'utf8');
        this.assertWithinLimit();
        break;
      case 'event':
        this.eventName = value;
        break;
      case 'id':
        // 规范：id 可以为空字符串，表示重置 Last-Event-ID
        this.eventId = value;
        break;
      case 'retry': {
        const parsed = Number(value);
        if (Number.isInteger(parsed) && parsed >= 0) this.retryMs = parsed;
        break;
      }
      default:
        // 未知字段按规范忽略
        break;
    }
    return null;
  }

  /** 组装并清空当前事件 */
  private dispatchEvent(): SseEvent | null {
    if (this.dataLines.length === 0) {
      // 仅有 event/id/retry 而无 data 的事件对 MCP 无意义，直接丢弃
      this.eventName = '';
      this.eventId = undefined;
      this.retryMs = undefined;
      this.eventBytes = 0;
      return null;
    }

    const event: SseEvent = {
      event: this.eventName || 'message',
      data: this.dataLines.join('\n'),
      ...(this.eventId !== undefined ? { id: this.eventId } : {}),
      ...(this.retryMs !== undefined ? { retry: this.retryMs } : {}),
    };

    this.eventName = '';
    this.dataLines = [];
    this.eventId = undefined;
    this.retryMs = undefined;
    this.eventBytes = 0;
    return event;
  }

  /** 校验当前缓冲区与事件内容未超过上限 */
  private assertWithinLimit(): void {
    if (this.bufferedBytes + this.eventBytes > this.maxEventBytes) {
      throw new SseParseError(`SSE 事件超过上限 ${this.maxEventBytes} 字节`);
    }
  }
}

/** 判断 JSON-RPC 消息是否携带 id（请求或响应） */
function hasRequestId(message: JSONRPCMessage): message is JSONRPCMessage & { id: RequestId } {
  return 'id' in message && message.id !== undefined;
}

/** 判断是否为 JSON-RPC 通知（无 id、有 method） */
function isNotification(message: JSONRPCMessage): boolean {
  return 'method' in message && !('id' in message);
}

/** 从消息中提取方法名 */
function methodOf(message: JSONRPCMessage): string | undefined {
  return 'method' in message && typeof message.method === 'string' ? message.method : undefined;
}

/**
 * MCP Streamable HTTP 客户端传输实现。
 *
 * 使用方式（通常无需直接实例化，由 connect.ts 统一封装）：
 * ```ts
 * const transport = new StreamableHttpTransport({ url: new URL('http://localhost:8083/mcp') });
 * const client = new Client({ name: 'demo', version: '1.0.0' });
 * await client.connect(transport);
 * ```
 */
export class StreamableHttpTransport implements Transport {
  onclose?: () => void;

  onerror?: (error: Error) => void;

  onmessage?: <T extends JSONRPCMessage>(message: T, extra?: MessageExtraInfo) => void;

  /** 服务端分配的会话 ID */
  sessionId?: string;

  private readonly url: URL;

  private readonly options: ResolvedOptions;

  private readonly logger: Logger;

  /** keep-alive 连接池（HTTP / HTTPS 各一个） */
  private readonly httpAgent: http.Agent;

  private readonly httpsAgent: https.Agent;

  private started = false;

  private closed = false;

  /** 传输级取消控制器：close() 时统一中断所有请求 */
  private readonly lifecycle = new AbortController();

  /** 进行中的请求：JSON-RPC id → HTTP 请求句柄 */
  private readonly activeRequests = new Map<RequestId, { request: ClientRequest; controller: AbortController }>();

  /** 消息队列（背压用） */
  private readonly queue: Array<{ message: JSONRPCMessage; source?: IncomingMessage }> = [];

  /** 当前因背压被暂停的来源流，队列下降后统一恢复 */
  private readonly pausedSources = new Set<IncomingMessage>();

  /** 串行消费队列的 Promise 链，保证消息顺序 */
  private drainChain: Promise<void> = Promise.resolve();

  /** 独立 GET SSE 流 */
  private standaloneRequest?: ClientRequest;

  private standaloneResponse?: IncomingMessage;

  /** 独立流是否被服务端声明不支持（405） */
  private standaloneDisabled = false;

  /** 独立流重连次数 */
  private reconnectAttempts = 0;

  private reconnectTimer?: NodeJS.Timeout;

  private idleTimer?: NodeJS.Timeout;

  /** 最近一次收到的事件 ID，用于 Last-Event-ID 断线续传 */
  private lastEventId?: string;

  /** 协议版本（initialize 响应后由 SDK 回填） */
  private protocolVersion?: string;

  constructor(options: StreamableHttpTransportOptions) {
    this.url = options.url;
    this.logger = options.logger ?? silentLogger;
    this.options = {
      requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      connectTimeoutMs: options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      maxRetries: options.maxRetries ?? DEFAULT_MAX_RETRIES,
      retryBaseDelayMs: options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS,
      retryMaxDelayMs: options.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS,
      retryPostRequests: options.retryPostRequests ?? false,
      maxEventBytes: options.maxEventBytes ?? DEFAULT_MAX_EVENT_BYTES,
      maxResponseBytes: options.maxResponseBytes ?? 8 * 1024 * 1024,
      highWaterMark: options.highWaterMark ?? DEFAULT_HIGH_WATER_MARK,
      streamIdleTimeoutMs: options.streamIdleTimeoutMs ?? 0,
      keepAliveMaxSockets: options.keepAliveMaxSockets ?? DEFAULT_KEEP_ALIVE_MAX_SOCKETS,
      keepAliveMaxFreeSockets: options.keepAliveMaxFreeSockets ?? DEFAULT_KEEP_ALIVE_MAX_FREE_SOCKETS,
      headers: options.headers ?? {},
      retryJitterRatio: options.retryJitterRatio ?? 0.2,
      random: options.random ?? Math.random,
    };

    // 连接复用：keep-alive Agent 让多次 POST / GET 复用同一批 TCP 连接
    const agentOptions = {
      keepAlive: true,
      maxSockets: this.options.keepAliveMaxSockets,
      maxFreeSockets: this.options.keepAliveMaxFreeSockets,
      scheduling: 'lifo' as const,
    };
    this.httpAgent = new http.Agent(agentOptions);
    this.httpsAgent = new https.Agent(agentOptions);
  }

  /** 启动传输（Streamable HTTP 无长连接前置动作，仅记录状态） */
  async start(): Promise<void> {
    if (this.closed) throw new StreamableHttpError('传输已关闭');
    this.started = true;
  }

  /**
   * 由 SDK 在 initialize 响应后回填协议版本。
   *
   * @param version 服务端协商出的协议版本
   */
  setProtocolVersion(version: string): void {
    this.protocolVersion = version;
  }

  /**
   * 发送 JSON-RPC 消息。
   *
   * 分支说明：
   * - notifications/cancelled：先转发取消通知，再中断目标请求的 HTTP 连接；
   * - 其他通知 / 响应：POST 后通常得到 202，无需等待业务结果；
   * - 请求（initialize / tools/list / tools/call）：POST 后按 Content-Type
   *   解析 JSON 或 SSE 响应，并把消息交给 onmessage。
   *
   * @param message JSON-RPC 消息
   * @param options SDK 传入的关联请求信息（如 relatedRequestId）
   */
  async send(message: JSONRPCMessage, options?: TransportSendOptions): Promise<void> {
    if (this.closed) throw new StreamableHttpError('传输已关闭');

    // 取消通知：SDK 在 AbortSignal 触发时会发送该通知
    if (isNotification(message) && methodOf(message) === 'notifications/cancelled') {
      await this.handleCancellation(message);
      return;
    }

    const isInitialize = methodOf(message) === 'initialize';
    const totalAttempts = isInitialize || this.options.retryPostRequests ? this.options.maxRetries + 1 : 1;

    let lastError: unknown;
    for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
      try {
        await this.postOnce(message);
        return;
      } catch (error) {
        lastError = error;
        if (this.closed || attempt >= totalAttempts || !this.isRetryable(error, isInitialize)) {
          throw error;
        }
        const delay = this.backoffDelay(attempt, this.retryAfterOf(error));
        this.logger.warn(
          `MCP 请求失败，第 ${attempt}/${totalAttempts - 1} 次重试前等待 ${delay}ms: ${toError(error).message}`,
        );
        await this.sleep(delay);
      }
    }

    throw lastError instanceof Error ? lastError : new StreamableHttpError(String(lastError));
  }

  /**
   * 关闭传输。
   *
   * 顺序：标记关闭 → 中断所有在途请求 → 销毁 GET 流 → 尽力发送 DELETE → 销毁连接池 → 通知 onclose。
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    this.clearReconnectTimer();
    this.clearIdleTimer();
    this.lifecycle.abort(createAbortError('传输已关闭'));

    // 中断所有在途 POST
    for (const { request, controller } of this.activeRequests.values()) {
      controller.abort(createAbortError('传输已关闭'));
      request.destroy(createAbortError('传输已关闭'));
    }
    this.activeRequests.clear();

    // 销毁独立 GET 流
    this.standaloneResponse?.destroy();
    this.standaloneRequest?.destroy();
    this.standaloneResponse = undefined;
    this.standaloneRequest = undefined;

    // 尽力结束服务端会话（失败不影响关闭流程）
    if (this.sessionId) {
      const sessionId = this.sessionId;
      this.sessionId = undefined;
      await this.sendDelete(sessionId);
    }

    this.httpAgent.destroy();
    this.httpsAgent.destroy();

    this.onclose?.();
  }

  /* ------------------------------------------------------------------ */
  /* 内部实现                                                            */
  /* ------------------------------------------------------------------ */

  /**
   * 发送一条消息并处理响应（不含重试）。
   *
   * @param message JSON-RPC 消息
   */
  private async postOnce(message: JSONRPCMessage): Promise<void> {
    const isInitialize = methodOf(message) === 'initialize';
    const requestId = hasRequestId(message) ? message.id : undefined;
    const body = JSON.stringify(message);
    const controller = new AbortController();

    // 请求级超时：到点后中断连接，避免请求永久挂起
    const timer = setTimeout(() => {
      controller.abort(new StreamableHttpTimeoutError(`MCP 请求超时（${this.options.requestTimeoutMs}ms）`));
    }, this.options.requestTimeoutMs);
    timer.unref?.();

    const requestHeaders = this.buildHeaders(isInitialize);
    // 显式声明长度，避免 chunked 传输在部分反向代理/网关下兼容性问题
    requestHeaders['Content-Length'] = String(Buffer.byteLength(body, 'utf8'));
    const { request, response } = this.createRequest('POST', requestHeaders, body, controller);

    if (requestId !== undefined) {
      this.activeRequests.set(requestId, { request, controller });
    }

    try {
      const res = await response;
      const status = res.statusCode ?? 0;
      const contentType = String(res.headers['content-type'] ?? '');

      // 记录会话 ID（initialize 响应头）
      const sessionHeader = res.headers['mcp-session-id'];
      if (sessionHeader) {
        this.sessionId = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader;
        this.logger.debug(`MCP 会话已建立: ${this.sessionId}`);
      }

      // 通知类消息：服务端返回 202，无响应体
      if (status === 202) {
        res.resume();
        if (isInitialize) this.startStandaloneStream();
        return;
      }

      // 会话失效：交给上层决定是否重建连接
      if (status === 404 && this.sessionId && !isInitialize) {
        res.resume();
        const expiredSession = this.sessionId;
        this.sessionId = undefined;
        throw new SessionExpiredError(`MCP 会话已失效: ${expiredSession}`);
      }

      // 其它非 2xx：读取有限响应体后抛出结构化错误
      if (status < 200 || status >= 300) {
        throw await this.toHttpError(res, status);
      }

      // SSE 流响应：逐事件解析，收到目标请求的响应后即可返回
      if (contentType.includes('text/event-stream')) {
        await this.consumeSseResponse(res, requestId);
        if (isInitialize) this.startStandaloneStream();
        return;
      }

      // JSON 响应：单条或批量 JSON-RPC 消息
      if (contentType.includes('application/json')) {
        const text = await this.readBody(res, this.options.maxResponseBytes);
        this.dispatchJsonPayload(text);
        if (isInitialize) this.startStandaloneStream();
        return;
      }

      // 204 / 205 或无内容：按通知处理
      res.resume();
      if (requestId !== undefined) {
        throw new StreamableHttpError(`服务端未返回可解析的响应（Content-Type: ${contentType || '无'}）`, status);
      }
      if (isInitialize) this.startStandaloneStream();
    } catch (error) {
      // 传输关闭导致的取消不向上抛业务错误
      if (this.closed) throw createAbortError('传输已关闭');
      throw this.normalizeRequestError(error, controller);
    } finally {
      clearTimeout(timer);
      if (requestId !== undefined) this.activeRequests.delete(requestId);
    }
  }

  /**
   * 处理 notifications/cancelled：先通知服务端，再中断原 HTTP 请求。
   *
   * 说明：服务端可能已经开始执行工具，取消通知用于尽可能停止；
   * 即使服务端不支持，本地 HTTP 连接也会被销毁，释放资源。
   */
  private async handleCancellation(message: JSONRPCMessage): Promise<void> {
    const params = 'params' in message && message.params && typeof message.params === 'object'
      ? (message.params as Record<string, unknown>)
      : undefined;
    const targetId = params?.requestId;
    const active =
      typeof targetId === 'number' || typeof targetId === 'string'
        ? this.activeRequests.get(targetId)
        : undefined;

    try {
      await this.postOnce(message);
    } catch (error) {
      // 取消通知本身失败不应影响调用方
      this.logger.debug(`发送取消通知失败: ${toError(error).message}`);
    }

    if (active) {
      const reason = createAbortError(`请求 ${String(targetId)} 已被客户端取消`);
      active.controller.abort(reason);
      active.request.destroy(reason);
    }
  }

  /**
   * 解析 POST 的 SSE 响应。
   *
   * 设计思路：
   * - 用 SseParser 增量解析，天然支持跨 chunk 的半行/半事件；
   * - 消息进入背压队列，由单一消费链顺序处理；
   * - 当收到 requestId 对应的 JSON-RPC 响应时，主动结束该 HTTP 响应流
   *   （规范允许服务端在响应后关闭，这里客户端也主动释放连接）。
   *
   * @param res HTTP 响应
   * @param requestId 当前请求的 JSON-RPC id（通知类为 undefined）
   */
  private consumeSseResponse(res: IncomingMessage, requestId: RequestId | undefined): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const parser = new SseParser(this.options.maxEventBytes);
      let settled = false;
      let finalizing = false;
      let responseSeen = false;

      /**
       * 结束消费：
       * - 先等待队列把已解析消息派发完，保证 onmessage 不丢消息；
       * - 成功时给服务端一个短暂的收尾窗口（等待 end/close），
       *   让底层 socket 正常归还 keep-alive 连接池，实现连接复用；
       * - 失败时直接销毁连接；
       * - finalizing 防止 data / end / close 多路事件重复结算。
       */
      const finalize = (error?: Error): void => {
        if (settled || finalizing) return;
        finalizing = true;
        void this.flushQueue().then(() => {
          if (settled) return;
          settled = true;

          if (error) {
            if (!res.destroyed) res.destroy();
            reject(error);
            return;
          }

          if (res.destroyed || res.complete) {
            resolve();
            return;
          }

          // 响应已拿到但流尚未结束：最多等待 100ms 让其自然结束，
          // 超时则销毁连接，避免服务端保持流打开导致调用方挂起。
          const releaseTimer = setTimeout(() => {
            if (!res.destroyed) res.destroy();
            resolve();
          }, 100);
          releaseTimer.unref?.();
          const done = (): void => {
            clearTimeout(releaseTimer);
            resolve();
          };
          res.once('end', done);
          res.once('close', done);
          // 排空剩余字节，促使 end 事件尽快触发
          res.resume();
        });
      };

      res.setEncoding('utf8');

      res.on('data', (chunk: string) => {
        if (settled) return;
        try {
          const messages = this.eventsToMessages(parser.feed(chunk), res);
          if (
            requestId !== undefined &&
            messages.some((message) => hasRequestId(message) && message.id === requestId)
          ) {
            // 已拿到目标响应：等队列派发完成后即可结束本次 send()
            responseSeen = true;
            finalize();
          }
        } catch (error) {
          finalize(toError(error));
        }
      });

      res.on('end', () => {
        if (settled) return;
        try {
          this.eventsToMessages(parser.flush(), res);
        } catch (error) {
          finalize(toError(error));
          return;
        }
        if (requestId !== undefined && !responseSeen) {
          finalize(new StreamableHttpError('SSE 流在返回响应前已结束'));
          return;
        }
        finalize();
      });

      res.on('error', (error) => finalize(toError(error)));
      res.on('close', () => {
        if (settled) return;
        // 正常读取到响应后的关闭是预期行为；未拿到响应则视为异常断开
        finalize(responseSeen ? undefined : new StreamableHttpError('SSE 连接意外关闭'));
      });
    });
  }

  /**
   * 建立独立 GET SSE 流，用于接收服务端主动推送。
   *
   * 服务端返回 405 表示不支持独立流（合法行为），此时不再重试；
   * 网络错误或 5xx 则按指数退避重连，支持 Last-Event-ID 断线续传。
   */
  private startStandaloneStream(): void {
    if (this.closed || this.standaloneDisabled || !this.sessionId) return;
    if (this.standaloneResponse || this.standaloneRequest) return;

    const controller = new AbortController();
    const headers: Record<string, string> = {
      ...this.baseHeaders(),
      Accept: 'text/event-stream',
    };
    if (this.lastEventId !== undefined) headers['Last-Event-ID'] = this.lastEventId;

    const { request, response } = this.createRequest('GET', headers, undefined, controller);
    this.standaloneRequest = request;

    void response
      .then((res) => {
        if (this.closed) {
          res.destroy();
          return;
        }

        const status = res.statusCode ?? 0;
        if (status === 405) {
          // 服务端不支持独立 SSE 流：合法降级，不视为错误
          this.standaloneDisabled = true;
          res.resume();
          this.standaloneRequest = undefined;
          this.logger.debug('服务端不支持独立 GET SSE 流，已降级为仅 POST 响应');
          return;
        }
        if (status === 404) {
          // 会话已失效：独立流不再重连，由上层重建连接
          res.resume();
          this.standaloneRequest = undefined;
          this.standaloneDisabled = true;
          this.emitError(new SessionExpiredError());
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          this.standaloneRequest = undefined;
          const error = new StreamableHttpError(`独立 SSE 流建立失败: HTTP ${status}`, status);
          this.emitError(error);
          // 仅 5xx / 429 等瞬时错误重连，4xx 直接放弃
          if (RETRYABLE_STATUS_CODES.has(status)) this.scheduleReconnect();
          return;
        }

        this.standaloneResponse = res;
        this.reconnectAttempts = 0;
        this.armIdleTimer();

        const parser = new SseParser(this.options.maxEventBytes);
        res.setEncoding('utf8');

        res.on('data', (chunk: string) => {
          this.armIdleTimer();
          try {
            const events = parser.feed(chunk);
            for (const event of events) {
              if (event.id !== undefined) this.lastEventId = event.id;
              if (event.retry !== undefined) {
                this.options.retryBaseDelayMs = Math.max(50, event.retry);
              }
            }
            this.eventsToMessages(events, res);
          } catch (error) {
            this.emitError(toError(error));
            res.destroy();
          }
        });

        // 只监听 error 与 close：close 一定会在 end / 异常 / 销毁后触发，
        // 统一在这里做清理与重连，避免 end + close 双重触发重复重连。
        res.on('error', (error) => this.emitError(toError(error)));
        res.on('close', () => this.handleStandaloneClosed());
      })
      .catch((error: unknown) => {
        this.standaloneRequest = undefined;
        if (this.closed) return;
        const normalized = toError(error);
        this.emitError(normalized);
        this.scheduleReconnect();
      });
  }

  /** 独立流关闭后的重连调度（带指数退避与抖动） */
  private handleStandaloneClosed(): void {
    this.standaloneResponse = undefined;
    this.standaloneRequest = undefined;
    this.clearIdleTimer();
    if (this.closed || this.standaloneDisabled) return;

    const delay = this.backoffDelay(this.reconnectAttempts + 1);
    if (this.reconnectAttempts >= this.options.maxRetries) {
      this.logger.warn(`独立 SSE 流重连达到上限（${this.options.maxRetries} 次），停止重连`);
      return;
    }
    this.reconnectAttempts += 1;
    this.logger.debug(`独立 SSE 流断开，${delay}ms 后第 ${this.reconnectAttempts} 次重连`);
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.startStandaloneStream();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  /** 网络错误后安排重连（用于 GET 流建立失败） */
  private scheduleReconnect(): void {
    if (this.closed || this.standaloneDisabled || this.reconnectTimer) return;
    if (this.reconnectAttempts >= this.options.maxRetries) return;
    const delay = this.backoffDelay(this.reconnectAttempts + 1);
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.startStandaloneStream();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  /**
   * 把 SSE 事件转换为 JSON-RPC 消息并入队。
   *
   * 单条事件 JSON 非法时只上报错误并跳过，不中断整条流，
   * 避免服务端偶发脏数据导致客户端连接不可用。
   */
  private eventsToMessages(events: SseEvent[], source?: IncomingMessage): JSONRPCMessage[] {
    const messages: JSONRPCMessage[] = [];
    for (const event of events) {
      if (event.data.trim() === '') continue;
      try {
        const parsed = JSON.parse(event.data) as JSONRPCMessage | JSONRPCMessage[];
        const batch = Array.isArray(parsed) ? parsed : [parsed];
        messages.push(...batch);
      } catch (error) {
        this.emitError(new SseParseError(`SSE 事件 JSON 解析失败: ${toError(error).message}`));
      }
    }
    if (messages.length > 0) this.enqueue(messages, source);
    return messages;
  }

  /** 解析 JSON 响应体（支持单条与批量） */
  private dispatchJsonPayload(text: string): void {
    if (text.trim() === '') return;
    let parsed: JSONRPCMessage | JSONRPCMessage[];
    try {
      parsed = JSON.parse(text) as JSONRPCMessage | JSONRPCMessage[];
    } catch (error) {
      throw new StreamableHttpError(`响应 JSON 解析失败: ${toError(error).message}`);
    }
    this.enqueue(Array.isArray(parsed) ? parsed : [parsed]);
  }

  /**
   * 消息入队（背压入口）。
   *
   * 当队列长度达到高水位时暂停来源流，消费下降后恢复；
   * 使用 Promise 链串行消费，保证 JSON-RPC 消息顺序。
   */
  private enqueue(messages: JSONRPCMessage[], source?: IncomingMessage): void {
    for (const message of messages) {
      this.queue.push({ message, source });
    }
    if (source && this.queue.length >= this.options.highWaterMark && !source.destroyed) {
      // 高水位：暂停所有来源的读取，形成 TCP 级背压
      this.pausedSources.add(source);
      source.pause();
    }
    this.drainChain = this.drainChain.then(() => this.drainOnce());
  }

  /** 串行消费队列中的消息 */
  private async drainOnce(): Promise<void> {
    while (this.queue.length > 0) {
      const item = this.queue.shift();
      if (!item) break;
      try {
        // 这里 await 消费者处理，形成自然背压：消费慢则不读取下一段数据
        await Promise.resolve(this.onmessage?.(item.message));
      } catch (error) {
        this.emitError(toError(error));
      }

      // 队列回落到低水位后，统一恢复所有被暂停的来源流，
      // 避免多来源（POST + GET）场景下某个流永久停摆。
      if (this.queue.length < this.options.highWaterMark && this.pausedSources.size > 0) {
        for (const source of this.pausedSources) {
          if (!source.destroyed) source.resume();
        }
        this.pausedSources.clear();
      }
    }
  }

  /** 等待当前队列完全消费（用于测试与关闭流程） */
  flushQueue(): Promise<void> {
    return this.drainChain;
  }

  /**
   * 创建 HTTP 请求。
   *
   * 关键点：
   * - 使用 keep-alive Agent 复用 TCP 连接；
   * - 建连超时只覆盖"发出请求到收到响应头"阶段，不会误伤长连接的 SSE 流；
   * - 传输关闭（lifecycle）或单请求取消（controller）都会销毁底层 socket；
   * - 成功拿到响应后立即移除监听器，避免长生命周期连接造成监听器泄漏。
   *
   * @param method HTTP 方法
   * @param headers 请求头
   * @param body 请求体（GET/DELETE 不传）
   * @param controller 单请求取消控制器
   * @param trackLifecycle 是否受传输级关闭信号约束（DELETE 需绕过）
   * @returns request：可主动销毁的请求句柄；response：响应 Promise
   */
  private createRequest(
    method: 'POST' | 'GET' | 'DELETE',
    headers: Record<string, string>,
    body: string | undefined,
    controller: AbortController,
    trackLifecycle = true,
  ): { request: ClientRequest; response: Promise<IncomingMessage> } {
    const isHttps = this.url.protocol === 'https:';
    const module = isHttps ? https : http;
    const agent = isHttps ? this.httpsAgent : this.httpAgent;

    let request!: ClientRequest;
    const response = new Promise<IncomingMessage>((resolve, reject) => {
      request = module.request(this.url, { method, headers, agent }, (res) => {
        // 收到响应头即视为建连成功，清理建连超时与事件监听
        clearTimeout(connectTimer);
        controller.signal.removeEventListener('abort', onRequestAbort);
        this.lifecycle.signal.removeEventListener('abort', onLifecycleAbort);
        resolve(res);
      });

      /** 建连超时：避免不可达地址长时间占用请求 */
      const connectTimer = setTimeout(() => {
        request.destroy(new StreamableHttpTimeoutError(`连接超时（${this.options.connectTimeoutMs}ms）`));
      }, this.options.connectTimeoutMs);
      connectTimer.unref?.();

      // 传输级关闭时同步中断
      const onLifecycleAbort = (): void => {
        request.destroy(createAbortError('传输已关闭'));
      };
      if (trackLifecycle) {
        if (this.lifecycle.signal.aborted) {
          request.destroy(createAbortError('传输已关闭'));
        } else {
          this.lifecycle.signal.addEventListener('abort', onLifecycleAbort, { once: true });
        }
      }

      const onRequestAbort = (): void => {
        request.destroy(controller.signal.reason as Error);
      };
      controller.signal.addEventListener('abort', onRequestAbort, { once: true });

      request.on('error', (error) => {
        clearTimeout(connectTimer);
        this.lifecycle.signal.removeEventListener('abort', onLifecycleAbort);
        controller.signal.removeEventListener('abort', onRequestAbort);
        reject(controller.signal.aborted ? controller.signal.reason : error);
      });

      if (body !== undefined) request.write(body);
      request.end();
    });

    return { request, response };
  }

  /** 构造通用请求头 */
  private baseHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json, text/event-stream',
      ...this.options.headers,
    };
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;
    if (this.protocolVersion) headers['MCP-Protocol-Version'] = this.protocolVersion;
    return headers;
  }

  /** 构造 POST 请求头（initialize 不携带会话相关头） */
  private buildHeaders(isInitialize: boolean): Record<string, string> {
    const headers = this.baseHeaders();
    headers['Content-Type'] = 'application/json';
    if (isInitialize) {
      delete headers['Mcp-Session-Id'];
      delete headers['MCP-Protocol-Version'];
    }
    return headers;
  }

  /** 读取完整响应体（带上限） */
  private readBody(res: IncomingMessage, limit: number): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > limit) {
          res.destroy();
          reject(new StreamableHttpError(`响应体超过上限 ${limit} 字节`));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      res.on('error', (error) => reject(toError(error)));
    });
  }

  /** 构造 HTTP 错误（读取有限响应体，避免日志泄露与膨胀） */
  private async toHttpError(res: IncomingMessage, status: number): Promise<StreamableHttpError> {
    let body = '';
    try {
      body = (await this.readBody(res, 2048)).slice(0, 2048);
    } catch {
      body = '';
    }
    const message = `MCP 请求失败: HTTP ${status}${body ? ` - ${body}` : ''}`;
    const error = new StreamableHttpError(message, status, body);
    error.retryAfterMs = parseRetryAfter(res.headers['retry-after']);
    return error;
  }

  /** 归一化请求异常（区分取消、超时、网络错误） */
  private normalizeRequestError(error: unknown, controller: AbortController): Error {
    if (controller.signal.aborted) {
      const reason = controller.signal.reason;
      if (reason instanceof StreamableHttpTimeoutError) return reason;
      if (reason instanceof Error && reason.name === 'AbortError') return reason;
      return createAbortError('请求已取消');
    }
    return toError(error);
  }

  /** 判断错误是否允许重试 */
  private isRetryable(error: unknown, isInitialize: boolean): boolean {
    if (error instanceof SessionExpiredError) return false;
    // 超时可能意味着服务端仍在处理，只有 initialize 允许重试
    if (error instanceof StreamableHttpTimeoutError) return isInitialize;
    if (error instanceof StreamableHttpError) {
      if (error.statusCode !== undefined) return RETRYABLE_STATUS_CODES.has(error.statusCode);
      return RETRYABLE_ERROR_CODES.has(error.code ?? '');
    }
    if (error instanceof Error) {
      const code = (error as Error & { code?: string }).code;
      if (code && RETRYABLE_ERROR_CODES.has(code)) return true;
    }
    return false;
  }

  /** 从错误中提取 Retry-After */
  private retryAfterOf(error: unknown): number | undefined {
    return error instanceof StreamableHttpError ? error.retryAfterMs : undefined;
  }

  /**
   * 计算指数退避 + 抖动。
   *
   * @param attempt 第几次重试（从 1 开始）
   * @param retryAfter 服务端建议的等待时间（优先）
   */
  private backoffDelay(attempt: number, retryAfter?: number): number {
    if (retryAfter !== undefined) return Math.min(retryAfter, this.options.retryMaxDelayMs);
    const exponential = Math.min(
      this.options.retryMaxDelayMs,
      this.options.retryBaseDelayMs * 2 ** Math.max(0, attempt - 1),
    );
    const jitter = exponential * this.options.retryJitterRatio * (this.options.random() * 2 - 1);
    return Math.max(0, Math.round(exponential + jitter));
  }

  /** Promise 形式 sleep */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref?.();
    });
  }

  /** 安全上报错误（回调本身抛错不应影响传输） */
  private emitError(error: Error): void {
    try {
      this.onerror?.(error);
    } catch (callbackError) {
      this.logger.warn('onerror 回调执行失败', callbackError);
    }
  }

  /** 重置 GET 流空闲定时器 */
  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (this.options.streamIdleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.logger.warn(`SSE 流空闲超时（${this.options.streamIdleTimeoutMs}ms），主动重连`);
      this.standaloneResponse?.destroy(new StreamableHttpTimeoutError('SSE 流空闲超时'));
    }, this.options.streamIdleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  /** 关闭时尽力发送 DELETE，释放服务端会话 */
  private async sendDelete(sessionId: string): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(createAbortError('DELETE 超时')), 2000);
    timer.unref?.();
    try {
      const { response } = this.createRequest(
        'DELETE',
        { ...this.options.headers, 'Mcp-Session-Id': sessionId },
        undefined,
        controller,
        // DELETE 发生在 close() 之后，必须绕过传输级取消信号
        false,
      );
      const res = await response;
      res.resume();
    } catch (error) {
      this.logger.debug(`发送 DELETE 结束会话失败（忽略）: ${toError(error).message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  /** 是否已启动（供测试与诊断） */
  get isStarted(): boolean {
    return this.started;
  }

  /** 是否已关闭（供测试与诊断） */
  get isClosed(): boolean {
    return this.closed;
  }
}
