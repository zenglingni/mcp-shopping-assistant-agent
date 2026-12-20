/**
 * 商城 Agent 编排层。
 *
 * 职责：把"用户问题 → 大模型 → 工具调用 → 工具结果回填 → 最终回答"的完整闭环封装成可测试单元。
 *
 * 核心设计：
 * - 依赖注入：LLM 客户端、工具执行器、工具定义全部由外部传入，本模块不读配置、不建连接，
 *   因此可以在单测里用桩对象完整覆盖"多轮工具调用 / 工具失败 / 参数非法"等分支；
 * - 事件驱动：通过 emit 回调向外广播 text_delta、tool_call_request 等事件，
 *   Web 层负责映射成 NDJSON 流，CLI 层负责打印，本层不感知传输形态；
 * - 协议正确性优先：严格按 OpenAI Chat Completions 的工具调用协议维护消息链路
 *   （assistant(tool_calls) 必须紧邻其后的 role:"tool" 结果），否则模型会"忘记"自己调用过什么。
 *
 * 修复的历史问题（原代码在 cli-client.ts / web-client.ts 中各写了一份）：
 * 1. 【工具结果回填协议错误】原实现把工具结果当作 `role: "user"` 消息塞回模型，
 *    不符合 OpenAI 工具调用协议（应为 role:"tool" + tool_call_id），
 *    导致模型无法正确关联"哪个调用得到了什么结果"，多工具场景下回答错乱；
 * 2. 【只支持一轮工具调用】原实现最多执行一次工具，复杂问题（先查商品再下单）无法完成；
 * 3. 【缺参/参数非法直接失败】解析工具参数异常时只打印日志，没有把错误回传给模型；
 * 4. 【历史消息未过滤】原实现直接把前端传入的 history 拼进 messages，
 *    攻击者可通过注入 system 角色覆盖系统提示词（提示词注入）。
 *    现只接受 user / assistant 且 content 为字符串的消息，并限制条数与长度。
 *
 * 注意事项：
 * - 本模块是有状态的（工具定义在 create 时快照），但 chat() 之间无共享可变状态，
 *   同一实例可被并发调用；不过 Web 层每次请求都会重新 create 一个实例以获取最新工具列表；
 * - 同一轮内的多个工具调用是**顺序执行**（await 逐个），不做并发，
 *   因为 MCP 会话与下单类工具存在先后依赖与幂等风险。
 */
import type { AgentEvent, ChatMessage, LlmTurnResult, OpenAiToolDefinition, ToolCall } from '../types.js';
import type { LlmClient } from '../llm/deepseek-client.js';
import { extractToolResultError, formatToolResult, parseToolArguments } from '../utils.js';
import { silentLogger, type Logger } from '../logger.js';

/** 用户单条消息最大长度，防止超长文本带来成本与注入风险 */
export const MAX_MESSAGE_LENGTH = 4000;

/** 默认系统提示词 */
export const DEFAULT_SYSTEM_PROMPT = [
  '你是智能商城助手，负责回答商品、库存、订单相关问题，并在用户明确表达购买意向时调用 purchase 工具下单。',
  '规则：',
  '1. 涉及商品/库存/订单的事实信息必须通过工具查询获得，禁止编造价格与库存；',
  '2. 下单前必须确认商品 ID、数量与客户姓名，信息缺失时先向用户提问；',
  '3. 工具返回错误时，向用户解释原因并给出可行建议；',
  '4. 使用简体中文回答，金额保留两位小数。',
].join('\n');

/** 一次工具执行的记录（用于前端展示与测试断言） */
export interface ToolExecutionRecord {
  /** 工具调用 ID */
  id: string;
  /** 工具名 */
  name: string;
  /** 解析后的参数 */
  args: Record<string, unknown>;
  /** 成功时的格式化结果 */
  result?: string;
  /** 失败时的错误信息 */
  error?: string;
}

/** Agent 单轮对话结果 */
export interface AgentResult {
  /** 最终正文 */
  text: string;
  /** 本轮执行的工具调用记录 */
  toolCalls: ToolExecutionRecord[];
  /** 实际调用大模型的轮次 */
  rounds: number;
  /** 完整消息链路（含工具消息），便于调试与回放 */
  messages: ChatMessage[];
}

/** chat() 入参 */
export interface ChatInput {
  /** 用户消息 */
  message: string;
  /** 历史消息（前端传入，会被严格清洗） */
  history?: ChatMessage[];
  /** 事件回调（流式文本、工具调用进度） */
  emit?: (event: AgentEvent) => void;
}

/** Agent 依赖 */
export interface ShoppingAgentOptions {
  /** 大模型客户端 */
  llm: LlmClient;
  /** 工具执行器（通常包装 MCP 的 callTool） */
  callTool: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  /** 可用工具定义 */
  tools: OpenAiToolDefinition[];
  /** 系统提示词 */
  systemPrompt?: string;
  /** 最多几轮"模型 → 工具"循环，默认 3 */
  maxToolRounds?: number;
  /** 最多携带多少条历史消息，默认 20 */
  maxHistoryMessages?: number;
  /** 日志器 */
  logger?: Logger;
}

/** Agent 接口 */
export interface ShoppingAgent {
  /** 执行一轮完整对话 */
  chat(input: ChatInput): Promise<AgentResult>;
  /** 当前注册的工具定义（只读副本） */
  listTools(): OpenAiToolDefinition[];
}

/** 历史消息清洗结果 */
export interface SanitizedHistory {
  messages: ChatMessage[];
  /** 被丢弃的消息条数，便于可观测性统计 */
  dropped: number;
}

/**
 * 清洗前端传入的历史消息。
 *
 * 规则：
 * - 只保留 role 为 user / assistant 且 content 为字符串的消息；
 * - 丢弃 tool / system 角色（防止提示词注入与伪造工具结果）；
 * - 单条内容截断到 MAX_MESSAGE_LENGTH；
 * - 只保留最后 maxMessages 条。
 *
 * @param history 原始历史
 * @param maxMessages 最大保留条数
 */
export function sanitizeHistory(history: unknown, maxMessages = 20): SanitizedHistory {
  if (!Array.isArray(history)) return { messages: [], dropped: 0 };

  const valid: ChatMessage[] = [];
  let dropped = 0;

  for (const item of history) {
    if (typeof item !== 'object' || item === null) {
      dropped += 1;
      continue;
    }
    const { role, content } = item as Partial<ChatMessage>;
    if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string') {
      dropped += 1;
      continue;
    }
    valid.push({ role, content: content.slice(0, MAX_MESSAGE_LENGTH) });
  }

  const trimmed = valid.length > maxMessages ? valid.slice(valid.length - maxMessages) : valid;
  return { messages: trimmed, dropped: dropped + (valid.length - trimmed.length) };
}

/**
 * 执行单个工具调用，并产出一条可展示、可回填的执行记录。
 *
 * 无论成功失败都会产出一条 ToolExecutionRecord，并把结果回填给模型，
 * 保证模型始终能继续推理，而不是因为一次工具失败就中断整个对话。
 *
 * 失败分三类，最终都收敛成 record.error：
 * 1. 参数不是合法 JSON 对象（本地校验失败，不发起调用）；
 * 2. MCP 返回 `isError: true`（协议级业务失败，不抛异常）；
 * 3. 执行器抛异常（网络/服务异常）。
 *
 * 副作用：通过 emit 依次广播 tool_call_request 与 tool_call_result 事件
 *（前端据此先出"正在调用"提示，再出可折叠的结果卡片）。
 *
 * @param toolCall 模型返回的工具调用
 * @param executor 工具执行器
 * @param emit 事件回调
 */
export async function executeToolCall(
  toolCall: ToolCall,
  executor: (name: string, args: Record<string, unknown>) => Promise<unknown>,
  emit: (event: AgentEvent) => void,
): Promise<ToolExecutionRecord> {
  const name = toolCall.function?.name ?? '';
  const parsed = parseToolArguments(toolCall.function?.arguments);
  // 工具调用 ID 缺失时生成兜底 ID，保证协议字段非空
  const id = toolCall.id || `call_${name || 'unknown'}`;

  emit({ type: 'tool_call_request', data: { id, name, arguments_str: toolCall.function?.arguments ?? '' } });

  if (!parsed.ok) {
    const record: ToolExecutionRecord = { id, name, args: {}, error: parsed.error };
    emit({ type: 'tool_call_result', data: record });
    return record;
  }

  try {
    const result = await executor(name, parsed.value);

    // MCP 协议的业务错误不会抛异常，而是返回 isError: true，
    // 这里必须显式识别，否则前端与监控会把失败当成功。
    const toolError = extractToolResultError(result);
    if (toolError !== null) {
      const record: ToolExecutionRecord = { id, name, args: parsed.value, error: toolError };
      emit({ type: 'tool_call_result', data: record });
      return record;
    }

    const record: ToolExecutionRecord = { id, name, args: parsed.value, result: formatToolResult(result) };
    emit({ type: 'tool_call_result', data: record });
    return record;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const record: ToolExecutionRecord = { id, name, args: parsed.value, error: message };
    emit({ type: 'tool_call_result', data: record });
    return record;
  }
}

/**
 * 创建商城 Agent。
 *
 * @param options 依赖与策略配置
 * @returns 具备 chat() 与 listTools() 的 Agent 实例
 */
export function createShoppingAgent(options: ShoppingAgentOptions): ShoppingAgent {
  const {
    llm,
    callTool,
    tools,
    systemPrompt = DEFAULT_SYSTEM_PROMPT,
    maxToolRounds = 3,
    maxHistoryMessages = 20,
    logger = silentLogger,
  } = options;

  // 深拷贝工具定义，避免外部在运行期修改导致行为漂移
  const toolDefinitions: OpenAiToolDefinition[] = tools.map((tool) => ({
    type: 'function',
    function: { ...tool.function },
  }));

  /** 对外暴露的工具列表：每次返回新副本，防止调用方篡改内部配置 */
  const listTools = (): OpenAiToolDefinition[] =>
    toolDefinitions.map((tool) => ({ type: 'function', function: { ...tool.function } }));

  return {
    listTools,

    /**
     * 执行一轮完整对话（可能包含多轮工具调用）。
     *
     * @param input.message 用户消息（会 trim，超长/为空直接抛错）
     * @param input.history 前端传入的历史消息，经 sanitizeHistory 严格清洗后才拼进上下文
     * @param input.emit    事件回调，缺省为 no-op
     * @returns 最终文本、本次工具调用记录、实际轮次与完整消息链路
     * @throws 入参非法，或 LLM 调用失败（后者会先广播 error 事件再抛出）
     *
     * 消息链路结构：system → 清洗后的 history → 本轮 user →（每轮追加 assistant/tool 对）。
     * 这样模型既能看到多轮上下文，又能看到本轮的完整工具调用轨迹。
     */
    async chat({ message, history, emit }: ChatInput): Promise<AgentResult> {
      // ---------- 1. 入参校验 ----------
      // 在进入模型调用前 fail fast，避免把非法输入送到计费接口
      if (typeof message !== 'string') throw new Error('消息不能为空');
      const normalizedMessage = message.trim();
      if (normalizedMessage === '') throw new Error('消息不能为空');
      if (normalizedMessage.length > MAX_MESSAGE_LENGTH) {
        throw new Error(`消息长度不能超过 ${MAX_MESSAGE_LENGTH} 个字符`);
      }

      const safeEmit: (event: AgentEvent) => void = emit ?? (() => {});
      // 历史消息必须清洗：既防提示词注入，也防超长历史把上下文窗口打爆
      const { messages: safeHistory, dropped } = sanitizeHistory(history, maxHistoryMessages);
      if (dropped > 0) logger.warn(`历史消息已过滤 ${dropped} 条非法或超限内容`);

      // system 放最前且只此一条：清洗规则保证 history 中不会混入 system/tool 角色
      const messages: ChatMessage[] = [
        { role: 'system', content: systemPrompt },
        ...safeHistory,
        { role: 'user', content: normalizedMessage },
      ];

      const toolRecords: ToolExecutionRecord[] = [];

      // ---------- 2. 模型 ↔ 工具 循环 ----------
      // 每轮：调一次模型 → 若有 tool_calls 则执行并回填 → 再进入下一轮。
      // 终止条件一：某一轮模型未产生工具调用（此时它的 content 即最终回答）；
      // 终止条件二：用满 maxToolRounds（防止模型反复调用工具导致死循环与成本失控）。
      // 说明：同一轮内的多个工具调用按顺序串行执行（await 逐个），不做并发。
      for (let round = 1; round <= maxToolRounds; round += 1) {
        let turn: LlmTurnResult;
        try {
          turn = await llm.streamChat({
            messages,
            tools: toolDefinitions,
            onTextDelta: (text) => safeEmit({ type: 'text_delta', content: text }),
            onReasoningDelta: (text) => safeEmit({ type: 'reasoning_delta', content: text }),
          });
        } catch (error) {
          safeEmit({ type: 'error', content: error instanceof Error ? error.message : String(error) });
          throw error;
        }

        // 没有工具调用 → 模型已给出最终回答
        if (turn.toolCalls.length === 0) {
          return { text: turn.content, toolCalls: toolRecords, rounds: round, messages };
        }

        // 顺序要求：先回填 assistant(tool_calls)，再逐条回填 tool 结果。
        // 这是协议硬约束：role:"tool" 的消息必须能通过 tool_call_id 追溯到
        // 紧邻其上、声明了该 tool_calls 的 assistant 消息，顺序错乱会导致接口 400。
        // 注意 content 可能为空串（模型只输出工具调用时），仍需原样放入。
        messages.push({ role: 'assistant', content: turn.content, tool_calls: turn.toolCalls });

        for (const toolCall of turn.toolCalls) {
          const record = await executeToolCall(toolCall, callTool, safeEmit);
          toolRecords.push(record);
          // 工具结果统一作为字符串回填：成功用格式化 JSON，失败包一层 { error }。
          // 用固定形状而不是自由文本，便于模型识别"这是错误"并据此调整参数重试。
          messages.push({
            role: 'tool',
            tool_call_id: record.id,
            content:
              record.error !== undefined ? JSON.stringify({ error: record.error }) : record.result ?? '{}',
          });
        }

        // 已用满工具轮次：基于已有信息收尾，避免死循环
        if (round === maxToolRounds) {
          safeEmit({ type: 'thinking_update', content: '工具调用轮次已达上限，正在总结结果...' });
          return { text: turn.content, toolCalls: toolRecords, rounds: round, messages };
        }

        safeEmit({ type: 'thinking_update', content: `已完成第 ${round} 轮工具调用，正在继续分析...` });
      }

      // 理论不可达（循环内必然 return），保留兜底以保证函数返回值类型完整
      return { text: '', toolCalls: toolRecords, rounds: maxToolRounds, messages };
    },
  };
}
