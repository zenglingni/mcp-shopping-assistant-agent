/**
 * 客户端共享类型定义。
 *
 * 这里定义与 OpenAI / DeepSeek 兼容的聊天协议类型，以及 MCP 工具的通用结构，
 * 保证 LLM 层、Agent 编排层、Web 层使用同一套类型，避免隐式结构漂移。
 *
 * 命名对应关系（跨模块的数据流）：
 * - McpToolDefinition：MCP tools/list 的原始结果（字段宽松，inputSchema 命名与协议一致）；
 * - OpenAiToolDefinition：经 utils.toOpenAiTools 转换后交给模型的定义（parameters 命名）；
 * - ChatMessage / ToolCall：送给模型的完整消息链路（含 role:"tool" 回填）；
 * - LlmTurnResult：单次流式调用的聚合结果（工具调用分片已合并、按 index 排序）；
 * - AgentEvent：Agent 向外广播的中间事件，由 web-server 映射为前端流式事件，
 *   或被 CLI 直接打印。
 *
 * 注意：本文件只有类型与常量，不产生任何运行时代码（除 type 声明外均为 interface/type），
 * 因此被多处引用也不会引入循环依赖风险。
 */

/** 聊天角色（OpenAI Chat Completions 协议） */
export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

/** 模型返回的工具调用 */
export interface ToolCall {
  /** 工具调用 ID，回填工具结果时必须原样带回 */
  id: string;
  /** 调用类型，目前固定为 function */
  type: 'function';
  /** 函数名与 JSON 字符串参数 */
  function: {
    name: string;
    arguments: string;
  };
}

/**
 * 一条聊天消息。
 *
 * 角色与字段的强制搭配（不满足会被模型接口拒绝）：
 * - system / user：只有 content；
 * - assistant：content（可为空串）+ 可选 tool_calls；
 * - tool：content（工具结果字符串）+ 必填 tool_call_id，
 *   且必须紧跟在声明了该 id 的 assistant 消息之后。
 */
export interface ChatMessage {
  role: ChatRole;
  /** tool 角色时是工具结果字符串；assistant 带工具调用时可为空串 */
  content: string;
  /** assistant 消息中的工具调用列表 */
  tool_calls?: ToolCall[];
  /** tool 消息对应的工具调用 ID */
  tool_call_id?: string;
}

/** OpenAI 兼容的工具定义（DeepSeek 同样使用该结构） */
export interface OpenAiToolDefinition {
  type: 'function';
  function: {
    name: string;
    description?: string;
    /** JSON Schema */
    parameters?: Record<string, unknown>;
  };
}

/** MCP 客户端返回的工具定义（字段比 OpenAI 更宽松） */
export interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

/** 单次 LLM 调用的结果 */
export interface LlmTurnResult {
  /** 正文内容 */
  content: string;
  /** 推理内容（DeepSeek Reasoner 等模型会返回 reasoning_content） */
  reasoningContent: string;
  /** 本轮产生的工具调用（已按 index 合并分片） */
  toolCalls: ToolCall[];
  /** 结束原因，例如 stop / tool_calls / length */
  finishReason?: string;
}

/**
 * Agent 事件（Web 层会映射为前端约定的流式事件）。
 *
 * - text_delta / reasoning_delta：增量文本，前端做打字机效果；
 * - thinking_update：阶段性提示文案（不含正文）；
 * - tool_call_request / tool_call_result：工具调用请求与结果，data 为结构化记录；
 * - error：致命错误，Agent 广播后会向上抛出，由路由补发 stream_end。
 */
export type AgentEventType =
  | 'text_delta'
  | 'reasoning_delta'
  | 'thinking_update'
  | 'tool_call_request'
  | 'tool_call_result'
  | 'error';

/** Agent 事件 */
export interface AgentEvent {
  type: AgentEventType;
  /** 文本类事件的增量内容 / 提示文案 */
  content?: string;
  /** 结构化事件数据（工具调用请求与结果） */
  data?: unknown;
}
