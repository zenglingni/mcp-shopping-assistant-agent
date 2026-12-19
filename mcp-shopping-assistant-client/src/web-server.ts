/**
 * Web 客户端 HTTP 层。
 *
 * 设计原则（可测试性改造）：
 * - createWebServerApp() 只做"协议转换 + 参数校验"，业务能力全部通过依赖注入传入；
 * - 测试无需启动 MCP 服务或真实大模型，即可完整覆盖所有路由分支；
 * - 保持与前端 public/script_sse.js 约定的流式事件格式完全兼容。
 *
 * 修复的历史问题：
 * 1. /api/call-tool 未校验工具名，任何字符串都会透传给 MCP（存在越权/脏数据风险）；
 * 2. /api/chat_sse 在处理异常时可能重复写响应头（headersSent 判断缺失）；
 * 3. 未限制消息长度与请求体大小，存在成本放大与内存攻击风险；
 * 4. 路由中间件用 @ts-ignore 掩盖了类型错误，现全部按真实类型实现。
 */
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentEvent, ChatMessage, OpenAiToolDefinition } from './types.js';
import { isRecord, isValidToolName } from './utils.js';
import { silentLogger, type Logger } from './logger.js';

/** 当前文件目录（用于定位 public 静态资源） */
const currentDir = path.dirname(fileURLToPath(import.meta.url));

/** 默认静态资源目录 */
export const DEFAULT_PUBLIC_DIR = path.resolve(currentDir, '../public');

/** 与 Agent 层保持一致的消息长度上限 */
export const MAX_MESSAGE_LENGTH = 4000;

/** chat 处理器入参 */
export interface ChatHandlerInput {
  message: string;
  history: ChatMessage[];
  emit: (event: AgentEvent) => void;
}

/** chat 处理器返回值 */
export interface ChatHandlerResult {
  text: string;
}

/** Web 层依赖 */
export interface WebServerDependencies {
  /** 获取当前可用工具（MCP 未连接时应抛错，由路由转为 503） */
  getTools: () => Promise<OpenAiToolDefinition[]>;
  /** 执行一轮对话 */
  chat: (input: ChatHandlerInput) => Promise<ChatHandlerResult>;
  /** 调用单个工具 */
  callTool: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  /** 日志器 */
  logger?: Logger;
  /** 静态资源目录 */
  publicDir?: string;
}

/** 前端约定的流式事件结构 */
type StreamEvent =
  | { type: 'stream_start' }
  | { type: 'stream_end' }
  | { type: 'text_delta'; content: string }
  | { type: 'thinking_update'; content: string }
  | { type: 'final_response_start'; content: string }
  | { type: 'tool_call_request'; data: unknown }
  | { type: 'tool_call_result'; data: unknown }
  | { type: 'error'; message: string };

/**
 * 把 Agent 事件映射为前端约定的流式事件。
 *
 * - reasoning_delta 与 text_delta 在前端统一按正文展示，避免 UI 改造成本；
 * - error 事件转换为 { type:'error', message }，与原实现保持一致。
 *
 * @param event Agent 事件
 */
export function mapAgentEventToStreamEvent(event: AgentEvent): StreamEvent | null {
  switch (event.type) {
    case 'text_delta':
    case 'reasoning_delta':
      return { type: 'text_delta', content: event.content ?? '' };
    case 'thinking_update':
      return { type: 'thinking_update', content: event.content ?? '' };
    case 'tool_call_request':
      return { type: 'tool_call_request', data: event.data };
    case 'tool_call_result':
      return { type: 'tool_call_result', data: event.data };
    case 'error':
      return { type: 'error', message: event.content ?? '未知错误' };
    default:
      return null;
  }
}

/**
 * 创建 Web 客户端 Express 应用。
 *
 * @param deps 依赖注入
 */
export function createWebServerApp(deps: WebServerDependencies): Express {
  const {
    getTools,
    chat,
    callTool,
    logger = silentLogger,
    publicDir = DEFAULT_PUBLIC_DIR,
  } = deps;

  const app = express();
  app.disable('x-powered-by');

  // 请求体大小限制：聊天场景 256KB 足够，超出直接 413，避免内存放大
  app.use(express.json({ limit: '256kb' }));

  // 基础安全响应头（无第三方依赖的轻量加固）
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  // 静态资源（index.html / styles.css / script_sse.js）
  app.use(express.static(publicDir));

  /** 首页 */
  app.get('/', (_req: Request, res: Response) => {
    res.sendFile(path.join(publicDir, 'index.html'));
  });

  const apiRouter = express.Router();

  /** 获取可用工具列表 */
  apiRouter.get('/tools', async (_req: Request, res: Response) => {
    try {
      const tools = await getTools();
      res.json({ tools });
    } catch (error) {
      // MCP 服务不可达属于依赖不可用，用 503 而不是 500
      logger.warn('获取工具列表失败', error);
      res.status(503).json({ error: 'MCP 服务暂不可用', message: errorMessage(error) });
    }
  });

  /**
   * 直接调用 MCP 工具。
   *
   * 校验链路：工具名必填 → 工具名格式合法 → 参数必须是对象 → 工具必须已注册。
   */
  apiRouter.post('/call-tool', async (req: Request, res: Response) => {
    try {
      const body: Record<string, unknown> = isRecord(req.body) ? req.body : {};
      const name = typeof body.name === 'string' ? body.name.trim() : '';

      if (name === '') {
        res.status(400).json({ error: '工具名称不能为空' });
        return;
      }
      if (!isValidToolName(name)) {
        res.status(400).json({ error: '工具名称不合法（仅允许字母、数字、下划线，且以字母开头）' });
        return;
      }

      const rawArgs = body.args ?? {};
      if (!isRecord(rawArgs)) {
        res.status(400).json({ error: '工具参数 args 必须是 JSON 对象' });
        return;
      }

      // 白名单校验：只允许调用服务端真实注册过的工具
      const tools = await getTools();
      if (!tools.some((tool) => tool.function.name === name)) {
        res.status(404).json({ error: `工具不存在: ${name}` });
        return;
      }

      const result = await callTool(name, rawArgs);
      res.json({ result });
    } catch (error) {
      logger.error('工具调用请求处理失败', error);
      // 依赖不可用（MCP 未连接）与工具执行失败统一归为 502（上游异常）
      res.status(502).json({ error: '工具调用失败', message: errorMessage(error) });
    }
  });

  /**
   * 流式聊天（NDJSON）。
   *
   * 事件顺序：stream_start → (thinking_update / text_delta / tool_*) → stream_end。
   * 出错时：headers 未发送 → 返回 JSON 错误；已发送 → 追加 error + stream_end 事件。
   */
  apiRouter.post('/chat_sse', async (req: Request, res: Response) => {
    try {
      const body: Record<string, unknown> = isRecord(req.body) ? req.body : {};
      const { message, history } = body;

      const validationError = validateMessage(message);
      if (validationError) {
        res.status(400).json({ error: validationError });
        return;
      }

      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      // 关闭 Nginx 等反向代理的缓冲，保证首字尽快到达浏览器
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();

      /** 安全写入：响应已结束时静默丢弃，避免 ERR_STREAM_WRITE_AFTER_END */
      const send = (event: StreamEvent): void => {
        if (!res.writableEnded) res.write(`${JSON.stringify(event)}\n`);
      };

      send({ type: 'stream_start' });
      send({ type: 'thinking_update', content: 'AI正在分析您的问题...' });

      await chat({
        message: String(message).trim(),
        history: Array.isArray(history) ? (history as ChatMessage[]) : [],
        emit: (event) => {
          const mapped = mapAgentEventToStreamEvent(event);
          if (mapped) send(mapped);
        },
      });

      send({ type: 'stream_end' });
      if (!res.writableEnded) res.end();
    } catch (error) {
      logger.error('聊天请求处理失败', error);
      if (!res.headersSent) {
        res.status(500).json({ error: errorMessage(error) });
        return;
      }
      if (!res.writableEnded) {
        res.write(`${JSON.stringify({ type: 'error', message: errorMessage(error) })}\n`);
        res.write(`${JSON.stringify({ type: 'stream_end' })}\n`);
        res.end();
      }
    }
  });

  /**
   * 非流式聊天（保留兼容）。
   *
   * 返回 { response, toolCalls }，方便脚本化调用与自动化测试。
   */
  apiRouter.post('/chat', async (req: Request, res: Response) => {
    try {
      const body: Record<string, unknown> = isRecord(req.body) ? req.body : {};
      const { message, history } = body;

      const validationError = validateMessage(message);
      if (validationError) {
        res.status(400).json({ error: validationError });
        return;
      }

      const toolCalls: unknown[] = [];
      const result = await chat({
        message: String(message).trim(),
        history: Array.isArray(history) ? (history as ChatMessage[]) : [],
        emit: (event) => {
          if (event.type === 'tool_call_result') toolCalls.push(event.data);
        },
      });

      res.json({ response: result.text, toolCalls });
    } catch (error) {
      logger.error('聊天请求处理失败', error);
      res.status(500).json({ error: errorMessage(error) });
    }
  });

  apiRouter.use((_req: Request, res: Response) => {
    res.status(404).json({ error: '接口不存在' });
  });

  app.use('/api', apiRouter);

  // 统一 404 与错误处理
  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: '资源不存在' });
  });

  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    // express.json 超限等中间件异常会走到这里
    logger.error('Web 服务未处理异常', err);
    if (res.headersSent) {
      if (!res.writableEnded) res.end();
      return;
    }
    // body-parser 的超限错误带有 type 字段
    const type = (err as Error & { type?: string }).type;
    if (type === 'entity.too.large') {
      res.status(413).json({ error: '请求体过大' });
      return;
    }
    res.status(500).json({ error: '服务器内部错误' });
  });

  return app;
}

/** 提取安全的错误文案（不泄露堆栈） */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 校验用户消息。
 *
 * @param message 原始消息
 * @returns 错误文案；合法时返回 null
 */
function validateMessage(message: unknown): string | null {
  if (typeof message !== 'string' || message.trim() === '') return '消息不能为空';
  if (message.length > MAX_MESSAGE_LENGTH) return `消息长度不能超过 ${MAX_MESSAGE_LENGTH} 个字符`;
  return null;
}
