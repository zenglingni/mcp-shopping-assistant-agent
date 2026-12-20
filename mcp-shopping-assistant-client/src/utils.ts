/**
 * 客户端通用工具函数。
 *
 * 修复的历史问题：
 * 1. 原 utils.ts 依赖 @anthropic-ai/sdk，但接入的却是 OpenAI 兼容协议，
 *    属于无效依赖；现已移除，减少依赖冲突面。
 * 2. 原 formatToolResult 对 undefined / 非 JSON 内容缺少兜底，可能返回 "undefined" 字符串。
 * 3. 原工具参数解析散落在 cli/web 两处且逻辑不一致，现收敛为 parseToolArguments。
 */
import type { McpToolDefinition, OpenAiToolDefinition } from './types.js';

/** 工具名合法格式：字母开头，仅允许字母/数字/下划线，最长 64 字符 */
export const TOOL_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** 判断是否为普通对象（排除 null 与数组），常用于校验来自网络的不可信数据 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 判断工具名是否合法。
 *
 * 作为类型守卫使用：`x is string` 让调用方在通过判断后可直接当字符串操作。
 * 限制格式的原因：工具名会被拼进 JSON Schema 与日志，且部分模型对
 * 非字母/数字/下划线的名字支持不稳定。
 */
export function isValidToolName(name: unknown): name is string {
  return typeof name === 'string' && TOOL_NAME_PATTERN.test(name);
}

/**
 * 格式化 MCP 工具调用结果，输出易于阅读的 JSON 文本。
 *
 * 支持三种输入：
 * - JSON 字符串：解析后美化；
 * - MCP 标准结果 `{ content: [{type:'text', text}] }`：提取文本并逐条美化；
 * - 其他对象：直接美化。
 *
 * @param result 任意工具返回
 * @returns 永远返回字符串，绝不抛异常（工具结果展示不应影响主流程）
 */
export function formatToolResult(result: unknown): string {
  try {
    if (typeof result === 'string') {
      // 字符串可能是 JSON，也可能就是普通文本
      try {
        return JSON.stringify(JSON.parse(result), null, 2);
      } catch {
        return result;
      }
    }

    if (isRecord(result) && Array.isArray(result.content)) {
      const textBlocks = result.content
        .filter((block): block is { type: string; text: string } =>
          isRecord(block) && block.type === 'text' && typeof block.text === 'string',
        )
        .map((block) => block.text);

      if (textBlocks.length > 0) {
        return textBlocks
          .map((text) => {
            try {
              return JSON.stringify(JSON.parse(text), null, 2);
            } catch {
              return text;
            }
          })
          .join('\n');
      }
    }

    if (result === undefined) return '{}';

    // JSON.stringify 对函数/符号返回 undefined，这里统一兜底
    return JSON.stringify(result, null, 2) ?? String(result);
  } catch {
    // 循环引用等极端场景：退化为字符串输出，保证调用方永远拿到可用文本
    return String(result);
  }
}

/**
 * 把 MCP 工具定义转换为 OpenAI / DeepSeek 兼容的工具定义。
 *
 * 过滤规则：工具名不合法或为空的工具直接丢弃，避免把脏数据传给模型。
 * 字段映射：inputSchema → parameters；缺省 description 补空串、
 * 缺省 inputSchema 补 `{ type:'object', properties:{} }`——二者缺失都会让部分模型报错。
 *
 * @param tools MCP 客户端返回的工具列表
 * @returns 新的定义数组（不复用入参对象，调用方可安全修改）
 */
export function toOpenAiTools(tools: readonly McpToolDefinition[]): OpenAiToolDefinition[] {
  return tools.filter((tool) => isValidToolName(tool?.name)).map((tool) => ({
    type: 'function' as const,
    function: {
      name: tool.name,
      description: tool.description ?? '',
      parameters: tool.inputSchema ?? { type: 'object', properties: {} },
    },
  }));
}

/** 工具参数解析结果（可辨识联合，便于类型安全的分支处理） */
export type ParsedToolArguments =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; error: string };

/**
 * 判断 MCP 工具结果是否为业务失败（isError: true）。
 *
 * 背景：MCP 协议约定业务错误不抛异常，而是返回 `{ isError: true, content: [...] }`。
 * 如果直接当成成功结果回填，前端会显示"成功"、日志与监控也无法区分失败，
 * 因此这里统一识别并提取可读错误信息。
 *
 * @param result 工具返回体
 * @returns 错误文案；非错误结果返回 null
 */
export function extractToolResultError(result: unknown): string | null {
  if (!isRecord(result) || result.isError !== true) return null;

  // 优先提取 content 中的文本块；没有文本块时退化为整个结果体的美化输出
  if (Array.isArray(result.content)) {
    const texts = result.content
      .filter((block): block is { type: string; text: string } =>
        isRecord(block) && block.type === 'text' && typeof block.text === 'string',
      )
      .map((block) => {
        try {
          return JSON.stringify(JSON.parse(block.text), null, 2);
        } catch {
          return block.text;
        }
      })
      .join('\n')
      .trim();

    if (texts !== '') return texts;
    return '工具执行失败';
  }

  const formatted = formatToolResult(result).trim();
  return formatted === '' ? '工具执行失败' : formatted;
}

/**
 * 解析模型返回的工具参数。
 *
 * 模型输出的 arguments 是 JSON 字符串，且可能为空串（无参工具）。
 * 解析失败时返回结构化错误，由上层把错误回传给模型而不是直接崩溃。
 *
 * @param raw 模型返回的 arguments 字符串
 */
export function parseToolArguments(raw: string | undefined | null): ParsedToolArguments {
  if (raw === undefined || raw === null || raw.trim() === '') {
    return { ok: true, value: {} };
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return { ok: false, error: '工具参数必须是 JSON 对象' };
    }
    return { ok: true, value: parsed };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `工具参数不是合法 JSON: ${message}` };
  }
}
