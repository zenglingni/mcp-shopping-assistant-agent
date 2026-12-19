/**
 * 测试夹具：可编程的假 LLM 客户端。
 *
 * 用于 Agent 单元测试：按预设顺序返回模型结果（或抛出异常），
 * 并记录每次调用入参，便于断言消息链路是否符合 OpenAI 工具调用协议。
 */
import type { LlmClient, StreamChatOptions } from '../../mcp-shopping-assistant-client/src/llm/deepseek-client.js';
import type { LlmTurnResult } from '../../mcp-shopping-assistant-client/src/types.js';

/** 预设的一轮结果 */
export type FakeTurn =
  | (Partial<LlmTurnResult> & { throwError?: undefined })
  | { throwError: Error };

/** 假 LLM 客户端 */
export interface FakeLlm extends LlmClient {
  /** 每次调用的入参记录 */
  calls: StreamChatOptions[];
}

/**
 * 创建假 LLM 客户端。
 *
 * @param turns 预设结果序列；用尽后返回空正文
 */
export function createFakeLlm(turns: FakeTurn[]): FakeLlm {
  const calls: StreamChatOptions[] = [];
  let cursor = 0;

  return {
    model: 'fake-model',
    endpoint: 'http://fake.local/chat/completions',
    calls,

    async streamChat(options: StreamChatOptions): Promise<LlmTurnResult> {
      calls.push(options);
      const turn = turns[cursor];
      cursor += 1;

      if (!turn) {
        return { content: '', reasoningContent: '', toolCalls: [] };
      }
      if ('throwError' in turn && turn.throwError) {
        throw turn.throwError;
      }

      // 模拟流式回调，便于验证 Agent 是否把增量转发给上层
      if (turn.content) {
        for (const piece of turn.content.match(/.{1,3}/gs) ?? []) {
          options.onTextDelta?.(piece);
        }
      }

      return {
        content: turn.content ?? '',
        reasoningContent: turn.reasoningContent ?? '',
        toolCalls: turn.toolCalls ?? [],
        finishReason: turn.finishReason,
      };
    },
  };
}
