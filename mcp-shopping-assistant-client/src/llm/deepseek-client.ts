/**
 * DeepSeek 流式聊天客户端（OpenAI Chat Completions 兼容协议）。
 *
 * 替换说明：
 * - 原实现直接 fetch 火山方舟 ARK 端点，模型 ID 与 URL 全部硬编码在 const.ts；
 * - 现统一改为 DEEPSEEK_BASE_URL / DEEPSEEK_MODEL 驱动，默认 deepseek-chat；
 * - 流式解析从"按 chunk 直接 split 换行"改为"带缓冲区的 SSE 逐行解析"，
 *   修复了跨 chunk 的半行 JSON 解析失败问题（原代码在高并发/大响应下必现）。
 *
 * 工具调用分片合并：
 * OpenAI/DeepSeek 流式协议中，tool_calls 会按 index 分成多个 delta 下发，
 * 例如第一片只带 name 与 id，后续片只带 arguments 片段。
 * 必须按 index 累积拼接，否则会拿到残缺参数（原代码正是直接在首个分片就执行工具，
 * 导致 purchase 工具的 items 参数经常解析失败）。
 *
 * 流式读取要点（改这两处极易引入偶发 bug）：
 * 1. 半行缓冲：`reader.read()` 返回的 chunk 与行边界无关，一个 JSON 事件可能被切成多块。
 *    因此用 buffer 保存"最后一条不完整的行"，等下一个 chunk 拼齐后再解析；
 *    流结束时还要 `decoder.decode()` 冲刷 + 处理残留 buffer，否则最后一条会丢。
 * 2. UTF-8 多字节：必须用 `decoder.decode(value, { stream: true })`，
 *    否则中文字符恰好被 chunk 边界切开时会解码出乱码（�）。
 * 3. 背压：每轮都 `await reader.read()`，读得慢时底层 TCP 窗口自然收缩，
 *    调用方不需要额外队列；同时 AbortController 的中止会让 read() 直接 reject，
 *    所以取消/超时无需手动 reader.cancel()。
 */
import { normalizeBaseUrl } from '../config.js';
import type { ChatMessage, LlmTurnResult, OpenAiToolDefinition, ToolCall } from '../types.js';
import { silentLogger, type Logger } from '../logger.js';

/** LLM 调用错误（带 HTTP 状态码与响应片段，便于定位） */
export class LlmApiError extends Error {
  constructor(
    message: string,
    /** HTTP 状态码，网络错误时为 undefined */
    public readonly status?: number,
    /** 响应体片段（最多 300 字符），用于排查 */
    public readonly bodySnippet?: string,
  ) {
    super(message);
    this.name = 'LlmApiError';
  }
}

/** streamChat 入参 */
export interface StreamChatOptions {
  /** 完整消息列表（含 system / history / 工具结果） */
  messages: ChatMessage[];
  /** 可用工具定义 */
  tools?: OpenAiToolDefinition[];
  /** 外部取消信号 */
  signal?: AbortSignal;
  /** 正文增量回调（用于流式展示） */
  onTextDelta?: (text: string) => void;
  /** 推理内容增量回调 */
  onReasoningDelta?: (text: string) => void;
}

/** LLM 客户端接口：便于在单元测试中注入桩实现 */
export interface LlmClient {
  /** 发起一次流式对话，等待结束后返回聚合结果 */
  streamChat(options: StreamChatOptions): Promise<LlmTurnResult>;
  /** 当前使用的模型名 */
  readonly model: string;
  /** 实际请求地址（便于排查与测试断言） */
  readonly endpoint: string;
}

/** 创建 DeepSeek 客户端的参数 */
export interface DeepSeekClientOptions {
  apiKey: string;
  baseUrl: string;
  model: string;
  maxTokens: number;
  temperature: number;
  timeoutMs: number;
  /** fetch 实现（测试注入），默认使用全局 fetch */
  fetchImpl?: typeof fetch;
  logger?: Logger;
}

/** 流式响应中单个 tool_call 分片的原始结构 */
interface RawToolCallDelta {
  index?: number;
  id?: string;
  type?: string;
  function?: {
    name?: string;
    arguments?: string;
  };
}

/** 流式响应中 delta 的原始结构 */
interface RawDelta {
  content?: string | null;
  reasoning_content?: string | null;
  tool_calls?: RawToolCallDelta[];
}

/** 流式响应中单个 choice 的原始结构 */
interface RawChoice {
  delta?: RawDelta;
  finish_reason?: string | null;
}

/** 流式响应体的原始结构 */
interface RawStreamChunk {
  choices?: RawChoice[];
}

/**
 * 拼接 chat/completions 请求地址。
 *
 * 兼容两种 Base URL：
 * - https://api.deepseek.com        → https://api.deepseek.com/chat/completions
 * - https://api.deepseek.com/v1     → https://api.deepseek.com/v1/chat/completions
 *
 * @param baseUrl 基础地址
 */
export function buildChatCompletionsUrl(baseUrl: string): string {
  return `${normalizeBaseUrl(baseUrl)}/chat/completions`;
}

/**
 * 把流式 tool_call 分片合并进累积表。
 *
 * 规则（与 OpenAI 协议一致）：
 * - 首次出现某个 index：初始化 id / type / name / arguments；
 * - 后续出现同 index：仅在字段存在时追加 arguments、补全 name/id。
 *
 * 为什么 name 用 `+=` 而不是覆盖：部分厂商会把函数名也拆成多个分片下发，
 * 追加才能同时兼容"一次给全名"和"分片给名"两种实现。
 *
 * 该函数被单独导出以便单元测试直接验证分片合并逻辑。
 *
 * @param accumulator index → 工具调用，函数就地修改该 Map（副作用）
 * @param delta 本次收到的分片
 */
export function mergeToolCallDelta(accumulator: Map<number, ToolCall>, delta: RawToolCallDelta): void {
  // 协议要求 index 必填；缺失时按 0 处理，避免整条调用被丢弃
  const index = typeof delta.index === 'number' && Number.isInteger(delta.index) ? delta.index : 0;
  const existing = accumulator.get(index);

  if (!existing) {
    accumulator.set(index, {
      id: delta.id ?? '',
      type: 'function',
      function: {
        name: delta.function?.name ?? '',
        arguments: delta.function?.arguments ?? '',
      },
    });
    return;
  }

  if (delta.id) existing.id = delta.id;
  if (delta.function?.name) existing.function.name += delta.function.name;
  if (typeof delta.function?.arguments === 'string') {
    existing.function.arguments += delta.function.arguments;
  }
}

/**
 * 创建 DeepSeek 客户端。
 *
 * 返回的实例无内部可变状态（每次 streamChat 使用独立的 AbortController），
 * 因此可被多个对话并发复用。
 *
 * @param options 客户端配置
 * @returns LlmClient（暴露 model / endpoint 便于日志与断言）
 */
export function createDeepSeekClient(options: DeepSeekClientOptions): LlmClient {
  const {
    apiKey,
    baseUrl,
    model,
    maxTokens,
    temperature,
    timeoutMs,
    fetchImpl = fetch,
    logger = silentLogger,
  } = options;

  const endpoint = buildChatCompletionsUrl(baseUrl);

  /** 读取错误响应体片段，最多保留 300 字符 */
  const readErrorSnippet = async (response: Response): Promise<string> => {
    try {
      const text = await response.text();
      return text.slice(0, 300);
    } catch {
      return '';
    }
  };

  const client: LlmClient = {
    model,
    endpoint,

    /**
     * 发起一次流式对话，把增量通过回调"旁路"推给调用方，同时聚合完整结果返回。
     *
     * 双通道设计：
     * - 回调（onTextDelta / onReasoningDelta）只负责"实时展示"，允许失败/缺失；
     * - 返回值（LlmTurnResult）是权威结果，Agent 层只用它来驱动工具调用与最终回答。
     * 这样即使前端断连，也不影响 Agent 拿到完整数据继续跑工具链路。
     *
     * @param options 消息、工具、取消信号与增量回调
     * @returns 聚合后的正文、推理内容、按 index 排序并合并后的工具调用、结束原因
     * @throws {LlmApiError} 缺 API Key、HTTP 非 2xx、空响应体、超时、取消、网络异常
     * @throws 不抛出原始异常类型：所有错误统一转换为 LlmApiError，便于上层按 status 分流
     */
    async streamChat({ messages, tools, signal, onTextDelta, onReasoningDelta }: StreamChatOptions): Promise<LlmTurnResult> {
      if (!apiKey) {
        throw new LlmApiError('缺少 DEEPSEEK_API_KEY，无法调用大模型');
      }

      // 组合"业务取消信号"与"超时信号"，任一触发都会中断请求。
      // 之所以不直接把外部 signal 传给 fetch：需要额外叠加超时，而 AbortSignal.any
      // 在旧运行时不可用，因此用手动桥接 + 独立 controller。
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error(`请求超时(${timeoutMs}ms)`)), timeoutMs);
      // unref：不让这个定时器阻止 Node 进程退出（CLI 场景很重要）
      timer.unref?.();
      const onAbort = (): void => controller.abort(signal?.reason);
      signal?.addEventListener('abort', onAbort, { once: true });

      try {
        const body: Record<string, unknown> = {
          model,
          messages,
          stream: true,
          max_tokens: maxTokens,
          temperature,
        };
        // 只有在存在工具时才传 tools，避免部分模型对空数组报错
        if (tools && tools.length > 0) {
          body.tools = tools;
          body.tool_choice = 'auto';
        }

        logger.debug(`调用大模型: ${endpoint} model=${model}`);

        const response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });

        if (!response.ok) {
          const snippet = await readErrorSnippet(response);
          throw new LlmApiError(
            `大模型接口返回错误: HTTP ${response.status} ${response.statusText}`,
            response.status,
            snippet,
          );
        }
        if (!response.body) {
          throw new LlmApiError('大模型接口返回了空响应体');
        }

        let content = '';
        let reasoningContent = '';
        let finishReason: string | undefined;
        const toolCallAccumulator = new Map<number, ToolCall>();

        /** 处理单行 SSE 数据（形如 `data: {json}`，另有空行与 `data: [DONE]` 终止标记） */
        const handleLine = (line: string): void => {
          const trimmed = line.trim();
          // 非 data: 行（空行、注释行、event: 行）一律忽略
          if (!trimmed.startsWith('data:')) return;

          const payload = trimmed.slice(5).trim();
          // 空 payload 是 SSE 分隔符；[DONE] 是协议终止标记，不携带 choices
          if (payload === '' || payload === '[DONE]') return;

          let chunk: RawStreamChunk;
          try {
            chunk = JSON.parse(payload) as RawStreamChunk;
          } catch (error) {
            // 单行解析失败不应中断整个流，记录后跳过（常见于厂商的非标准心跳行）
            logger.warn('解析流式响应行失败，已跳过', error);
            return;
          }

          // 只消费第一个 choice：本场景不支持 n>1 的多候选
          const choice = chunk.choices?.[0];
          if (!choice) return;
          if (choice.finish_reason) finishReason = choice.finish_reason;

          const delta = choice.delta;
          if (!delta) return;

          // reasoning_content 与 content 是两个独立通道：
          // 前者是思维链（不对外展示为正文），后者才是回答正文
          if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') {
            reasoningContent += delta.reasoning_content;
            onReasoningDelta?.(delta.reasoning_content);
          }
          if (typeof delta.content === 'string' && delta.content !== '') {
            content += delta.content;
            onTextDelta?.(delta.content);
          }
          // 工具调用分片：交给 mergeToolCallDelta 按 index 合并，
          // 注意此处只累积、不执行——必须等整条流结束后 arguments 才完整
          if (Array.isArray(delta.tool_calls)) {
            for (const toolCallDelta of delta.tool_calls) {
              mergeToolCallDelta(toolCallAccumulator, toolCallDelta);
            }
          }
        };

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        // 逐块读取，保留最后一行不完整的内容到下一次读取。
        // 这里的 `await reader.read()` 同时承担背压作用：处理慢则不再主动拉取，
        // 数据在底层 socket 缓冲区堆积，由 TCP 窗口反压服务端，无需自建队列。
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          // stream:true 让解码器保留跨 chunk 的不完整 UTF-8 字节序列（中文场景必需）
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          // 最后一段可能是半行，留到下一次拼接；兼容 CRLF 与 LF
          buffer = lines.pop() ?? '';
          for (const line of lines) handleLine(line);
        }
        // 冲刷解码器与残留缓冲，避免最后一行丢失
        buffer += decoder.decode();
        if (buffer.trim() !== '') handleLine(buffer);

        // Map → 数组：按 index 升序还原模型给出的调用顺序（分片可能乱序到达，显式排序更稳妥）
        const toolCalls = [...toolCallAccumulator.entries()]
          .sort(([left], [right]) => left - right)
          .map(([, toolCall]) => toolCall)
          // 过滤掉 name 为空的分片，这类数据无法执行
          .filter((toolCall) => toolCall.function.name.trim() !== '');

        return { content, reasoningContent, toolCalls, finishReason };
      } catch (error) {
        // 统一转换为 LlmApiError，便于上层识别超时/取消/网络错误
        if (error instanceof LlmApiError) throw error;

        // 取消/超时会让 fetch 抛出 AbortError（各运行时名称/信息不一致），
        // 因此改用 controller.signal.aborted 判定，再用"外部 signal 是否已 abort"
        // 区分用户主动取消与超时，保证错误文案准确。
        if (controller.signal.aborted) {
          const reason = signal?.aborted ? '请求已被取消' : `请求超时(${timeoutMs}ms)`;
          throw new LlmApiError(reason);
        }

        const message = error instanceof Error ? error.message : String(error);
        throw new LlmApiError(`调用大模型失败: ${message}`);
      } finally {
        // 无论成功失败都要清理定时器与监听器，否则长驻 Web 进程会累积泄漏
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
    },
  };

  return client;
}
