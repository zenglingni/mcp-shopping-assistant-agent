/**
 * 客户端共享类型定义。
 *
 * 这里定义与 OpenAI / DeepSeek 兼容的聊天协议类型，以及 MCP 工具的通用结构，
 * 保证 LLM 层、Agent 编排层、Web 层使用同一套类型，避免隐式结构漂移。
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

/** 一条聊天消息 */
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

/** Agent 对外广播的事件（Web 层会映射为前端约定的流式事件） */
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
