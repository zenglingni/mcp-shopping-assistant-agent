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
 *
 * 路由总览（前端 script_sse.js 与这些接口一一对应）：
 * - GET  /            → index.html（单页 + 静态资源）
 * - GET  /api/tools   → 工具列表，供右侧面板渲染；MCP 不可用时 503
 * - POST /api/call-tool → 直接调工具（调试/脚本用），校验链见该路由注释
 * - POST /api/chat_sse  → 流式聊天正文接口（NDJSON，一行一个事件）
 * - POST /api/chat      → 非流式聊天（兼容脚本化调用）
 *
 * 流式接口为什么用 NDJSON 而不是标准 SSE：
 * - SSE（text/event-stream）需 `data:` 前缀与双换行分帧，且浏览器 EventSource 只支持 GET；
 * - 本场景要 POST 携带 history，直接复用 fetch + ReadableStream 更简单，
 *   约定"一行一个 JSON 对象"，前端按 \n 切分即可，无需额外解析器。
 *
 * 中间件顺序不可随意调整：JSON 解析 → 安全响应头 → 静态资源 → /api 路由 → 404 → 错误处理。
 * 把错误处理放最后，才能捕获前面所有中间件（含 body-parser）抛出的异常。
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
 *   （前端只需处理一种"文本增量"，将来若要单独展示思维链，改这里即可，不用动前端）
 * - error 事件转换为 { type:'error', message }，与原实现保持一致；
 * - 返回 null 表示"该事件不需要下发给前端"，由调用方静默丢弃。
 *
 * @param event Agent 事件
 * @returns 前端事件；未知/不可映射类型返回 null（保证前端不会收到无法识别的 type）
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
 * @param deps 依赖注入（getTools / chat / callTool 三个能力 + 可选 logger、静态目录）
 * @returns 已配置好全部中间件与路由的 Express 实例（不包含 listen）
 *
 * 副作用：无（不监听端口、不建连接）。端口绑定在 web-client.ts 的 bootstrap 中完成，
 * 这样测试可以直接用 supertest 等工具对 app 发起请求。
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
  // （超限错误的 type 为 entity.too.large，会在末尾的错误处理器里被转成 413 JSON）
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

  /**
   * 获取可用工具列表（前端右侧面板数据源）。
   *
   * 每次请求都实时向 MCP 拉取（getTools 内部有懒连接 + 单飞），
   * 因此 MCP 端新增工具后前端刷新页面即可看到，无需重启 Web 客户端。
   */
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
   * 状态码约定：
   * - 400 参数问题（缺名/名字非法/args 非对象）；
   * - 404 工具未注册（与 400 区分，便于调用方判断是"写错参数"还是"工具不存在"）；
   * - 502 上游执行失败（MCP 未连接或工具内部异常）。
   *
   * 安全设计：最后一步的"已注册"白名单校验不可省略——否则任意字符串都会被透传给
   * MCP 服务端，既可能触发未知工具的错误，也扩大了攻击面。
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
   *
   * 关于 stream_end：它是前端"收尾信号"——触发打字机中止、用累积文本整体渲染 Markdown、
   * 回填历史。因此**任何分支都必须发出**（包括异常分支），否则前端会一直停留在
   * "思考中"或半截文本状态。
   *
   * history 在这里只做"是否为数组"的最低限度校验后原样透传，
   * 真正的安全清洗（丢弃 system/tool 角色、限长限量）在 Agent 的 sanitizeHistory 中完成，
   * 避免同一套规则在两层各写一遍而出现偏差。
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

      // 先写响应头再发数据：flushHeaders() 立即把头部推给客户端，
      // 让浏览器尽早进入"可读流"状态（否则要等第一批 body 数据才建流）。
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
      // 分支一：此时还只是 JSON 错误响应（尚未进入流式模式），客户端会走 !response.ok 分支
      if (!res.headersSent) {
        res.status(500).json({ error: errorMessage(error) });
        return;
      }
      // 分支二：流已开始，无法再改状态码，只能"补发"error + stream_end 让前端正常收尾。
      // 这里直接用 res.write 而不是 send()，目的是显式保证两条事件都会被写出。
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
   *
   * 实现要点：复用同一个 chat 能力，但只把 tool_call_result 事件收集起来作为
   * 调试信息返回；文本增量没有意义（会被完整文本覆盖），因此直接使用 result.text。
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

  // 两级 404：先兜住 /api/* 下的未匹配路径（返回 JSON，便于前端统一处理），
  // 再兜住其余所有路径。Express 的中间件按声明顺序匹配，因此 apiRouter 的 404 必须在挂载前声明。
  apiRouter.use((_req: Request, res: Response) => {
    res.status(404).json({ error: '接口不存在' });
  });

  app.use('/api', apiRouter);

  // 统一 404 与错误处理
  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: '资源不存在' });
  });

  // Express 错误处理器必须声明 4 个参数，否则不会被识别为错误中间件
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    // express.json 超限等中间件异常会走到这里
    logger.error('Web 服务未处理异常', err);
    // 已经发过头（例如流式响应中途出错）：只能结束连接，不能再尝试改状态码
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
    // 对外只给通用文案：不返回堆栈/内部细节，细节留在服务端日志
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
 * 只做"类型 + 非空 + 长度"三项，且**在进入流式模式之前**调用——
 * 一旦写了响应头就无法再返回 400，因此校验必须前置。
 *
 * @param message 原始消息（来自 req.body，类型不可信）
 * @returns 错误文案；合法时返回 null
 */
function validateMessage(message: unknown): string | null {
  if (typeof message !== 'string' || message.trim() === '') return '消息不能为空';
  if (message.length > MAX_MESSAGE_LENGTH) return `消息长度不能超过 ${MAX_MESSAGE_LENGTH} 个字符`;
  return null;
}
