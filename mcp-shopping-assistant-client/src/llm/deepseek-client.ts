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
 * 该函数被单独导出以便单元测试直接验证分片合并逻辑。
 *
 * @param accumulator index → 工具调用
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
 * @param options 客户端配置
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

    async streamChat({ messages, tools, signal, onTextDelta, onReasoningDelta }: StreamChatOptions): Promise<LlmTurnResult> {
      if (!apiKey) {
        throw new LlmApiError('缺少 DEEPSEEK_API_KEY，无法调用大模型');
      }

      // 组合"业务取消信号"与"超时信号"，任一触发都会中断请求
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error(`请求超时(${timeoutMs}ms)`)), timeoutMs);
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

        /** 处理单行 SSE 数据 */
        const handleLine = (line: string): void => {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) return;

          const payload = trimmed.slice(5).trim();
          if (payload === '' || payload === '[DONE]') return;

          let chunk: RawStreamChunk;
          try {
            chunk = JSON.parse(payload) as RawStreamChunk;
          } catch (error) {
            // 单行解析失败不应中断整个流，记录后跳过（常见于厂商的非标准心跳行）
            logger.warn('解析流式响应行失败，已跳过', error);
            return;
          }

          const choice = chunk.choices?.[0];
          if (!choice) return;
          if (choice.finish_reason) finishReason = choice.finish_reason;

          const delta = choice.delta;
          if (!delta) return;

          if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') {
            reasoningContent += delta.reasoning_content;
            onReasoningDelta?.(delta.reasoning_content);
          }
          if (typeof delta.content === 'string' && delta.content !== '') {
            content += delta.content;
            onTextDelta?.(delta.content);
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const toolCallDelta of delta.tool_calls) {
              mergeToolCallDelta(toolCallAccumulator, toolCallDelta);
            }
          }
        };

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        // 逐块读取，保留最后一行不完整的内容到下一次读取
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';
          for (const line of lines) handleLine(line);
        }
        // 冲刷解码器与残留缓冲，避免最后一行丢失
        buffer += decoder.decode();
        if (buffer.trim() !== '') handleLine(buffer);

        const toolCalls = [...toolCallAccumulator.entries()]
          .sort(([left], [right]) => left - right)
          .map(([, toolCall]) => toolCall)
          // 过滤掉 name 为空的分片，这类数据无法执行
          .filter((toolCall) => toolCall.function.name.trim() !== '');

        return { content, reasoningContent, toolCalls, finishReason };
      } catch (error) {
        // 统一转换为 LlmApiError，便于上层识别超时/取消/网络错误
        if (error instanceof LlmApiError) throw error;

        if (controller.signal.aborted) {
          const reason = signal?.aborted ? '请求已被取消' : `请求超时(${timeoutMs}ms)`;
          throw new LlmApiError(reason);
        }

        const message = error instanceof Error ? error.message : String(error);
        throw new LlmApiError(`调用大模型失败: ${message}`);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
    },
  };

  return client;
}
