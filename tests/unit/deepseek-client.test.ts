/**
 * 单元测试：DeepSeek 流式客户端。
 *
 * 这是本次"模型替换"的核心模块，重点覆盖：
 * - 请求构造：URL / 模型 / Header / tools 协议字段；
 * - SSE 解析：跨 chunk 半行、UTF-8 多字节字符被切断、[DONE]、脏数据；
 * - 工具调用分片合并（原项目最大缺陷）；
 * - 异常：非 2xx、空响应体、缺 Key、网络错误、超时、外部取消。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  LlmApiError,
  buildChatCompletionsUrl,
  createDeepSeekClient,
  mergeToolCallDelta,
} from '../../mcp-shopping-assistant-client/src/llm/deepseek-client.js';
import type { ToolCall } from '../../mcp-shopping-assistant-client/src/types.js';

/** 把 SSE 事件数组拼成文本 */
function sseText(events: string[]): string {
  return events.join('');
}

/** 构造一个按固定字节长度切分的流式 Response（可切断多字节字符与行） */
function streamingResponse(text: string, chunkBytes = 7): Response {
  const bytes = new TextEncoder().encode(text);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let index = 0; index < bytes.length; index += chunkBytes) {
        controller.enqueue(bytes.slice(index, index + chunkBytes));
      }
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

/** 构造普通 JSON Response */
function jsonResponse(body: string, status = 200, statusText = 'OK'): Response {
  return new Response(body, { status, statusText, headers: { 'Content-Type': 'application/json' } });
}

/** 创建一个成功返回指定 SSE 文本的 fetch 桩 */
function fetchReturning(text: string, chunkBytes = 7) {
  return vi.fn(async () => streamingResponse(text, chunkBytes)) as unknown as typeof fetch;
}

/** 测试用基础配置 */
const baseOptions = {
  apiKey: 'sk-test',
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-chat',
  maxTokens: 1024,
  temperature: 0.3,
  timeoutMs: 5000,
};

describe('buildChatCompletionsUrl', () => {
  it('应拼接 /chat/completions', () => {
    expect(buildChatCompletionsUrl('https://api.deepseek.com')).toBe(
      'https://api.deepseek.com/chat/completions',
    );
  });

  it('结尾斜杠不应产生双斜杠', () => {
    expect(buildChatCompletionsUrl('https://api.deepseek.com/')).toBe(
      'https://api.deepseek.com/chat/completions',
    );
  });

  it('应保留 /v1 前缀', () => {
    expect(buildChatCompletionsUrl('https://api.deepseek.com/v1')).toBe(
      'https://api.deepseek.com/v1/chat/completions',
    );
  });

  it('空地址应回退到官方地址', () => {
    expect(buildChatCompletionsUrl('')).toBe('https://api.deepseek.com/chat/completions');
  });
});

describe('mergeToolCallDelta - 工具调用分片合并', () => {
  it('首个分片应初始化调用信息', () => {
    const accumulator = new Map<number, ToolCall>();
    mergeToolCallDelta(accumulator, {
      index: 0,
      id: 'call_1',
      type: 'function',
      function: { name: 'purchase', arguments: '' },
    });

    expect(accumulator.get(0)).toEqual({
      id: 'call_1',
      type: 'function',
      function: { name: 'purchase', arguments: '' },
    });
  });

  it('后续分片应追加 arguments', () => {
    const accumulator = new Map<number, ToolCall>();
    mergeToolCallDelta(accumulator, { index: 0, function: { name: 'purchase', arguments: '{"items"' } });
    mergeToolCallDelta(accumulator, { index: 0, function: { arguments: ':[{"productId"' } });
    mergeToolCallDelta(accumulator, { index: 0, function: { arguments: ':1}]}' } });

    expect(accumulator.get(0)?.function.arguments).toBe('{"items":[{"productId":1}]}');
  });

  it('缺少 index 时应按 0 处理', () => {
    const accumulator = new Map<number, ToolCall>();
    mergeToolCallDelta(accumulator, { function: { name: 'getProducts' } });
    expect(accumulator.get(0)?.function.name).toBe('getProducts');
  });

  it('应支持多个并行工具调用（不同 index）', () => {
    const accumulator = new Map<number, ToolCall>();
    mergeToolCallDelta(accumulator, { index: 0, id: 'a', function: { name: 'getProducts', arguments: '' } });
    mergeToolCallDelta(accumulator, { index: 1, id: 'b', function: { name: 'getInventory', arguments: '' } });
    mergeToolCallDelta(accumulator, { index: 1, function: { arguments: '{}' } });

    expect(accumulator.size).toBe(2);
    expect(accumulator.get(1)?.function.arguments).toBe('{}');
  });

  it('后续分片中的 id 应覆盖旧值', () => {
    const accumulator = new Map<number, ToolCall>();
    mergeToolCallDelta(accumulator, { index: 0, id: 'old', function: { name: 'x', arguments: '' } });
    mergeToolCallDelta(accumulator, { index: 0, id: 'new' });
    expect(accumulator.get(0)?.id).toBe('new');
  });
});

describe('createDeepSeekClient - 请求构造', () => {
  it('应使用 DeepSeek 地址、模型与 Bearer 认证', async () => {
    const fetchImpl = fetchReturning(sseText(['data: [DONE]\n\n']));
    const client = createDeepSeekClient({ ...baseOptions, fetchImpl });

    await client.streamChat({ messages: [{ role: 'user', content: 'hi' }] });

    expect(client.endpoint).toBe('https://api.deepseek.com/chat/completions');
    expect(client.model).toBe('deepseek-chat');

    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(url).toBe('https://api.deepseek.com/chat/completions');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-test');

    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body.model).toBe('deepseek-chat');
    expect(body.stream).toBe(true);
    expect(body.max_tokens).toBe(1024);
    expect(body.temperature).toBe(0.3);
    // 无工具时不传 tools，避免部分模型报错
    expect(body.tools).toBeUndefined();
  });

  it('存在工具时应传 tools 与 tool_choice=auto', async () => {
    const fetchImpl = fetchReturning(sseText(['data: [DONE]\n\n']));
    const client = createDeepSeekClient({ ...baseOptions, fetchImpl });

    await client.streamChat({
      messages: [{ role: 'user', content: 'hi' }],
      tools: [
        {
          type: 'function',
          function: { name: 'getProducts', description: '获取商品', parameters: { type: 'object', properties: {} } },
        },
      ],
    });

    const [, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body.tool_choice).toBe('auto');
    expect(Array.isArray(body.tools)).toBe(true);
  });

  it('缺少 API Key 时应直接失败且不发请求', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const client = createDeepSeekClient({ ...baseOptions, apiKey: '', fetchImpl });

    await expect(client.streamChat({ messages: [] })).rejects.toThrowError(/DEEPSEEK_API_KEY/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('createDeepSeekClient - SSE 解析', () => {
  it('应聚合正文增量并触发 onTextDelta', async () => {
    const text = sseText([
      'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"，世界"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ]);
    const deltas: string[] = [];
    // 故意用很小的分片，强制跨 chunk 截断（含中文多字节字符）
    const client = createDeepSeekClient({ ...baseOptions, fetchImpl: fetchReturning(text, 5) });

    const result = await client.streamChat({
      messages: [{ role: 'user', content: 'hi' }],
      onTextDelta: (delta) => deltas.push(delta),
    });

    expect(result.content).toBe('你好，世界');
    expect(result.finishReason).toBe('stop');
    expect(deltas.join('')).toBe('你好，世界');
    expect(result.toolCalls).toEqual([]);
  });

  it('应聚合 reasoning_content', async () => {
    const text = sseText([
      'data: {"choices":[{"delta":{"reasoning_content":"思考中"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"答案"}}]}\n\n',
      'data: [DONE]\n\n',
    ]);
    const reasoning: string[] = [];
    const client = createDeepSeekClient({ ...baseOptions, fetchImpl: fetchReturning(text) });

    const result = await client.streamChat({
      messages: [],
      onReasoningDelta: (delta) => reasoning.push(delta),
    });

    expect(result.reasoningContent).toBe('思考中');
    expect(result.content).toBe('答案');
    expect(reasoning.join('')).toBe('思考中');
  });

  it('跨 chunk 的工具调用参数应被完整合并', async () => {
    const text = sseText([
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"purchase","arguments":""}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"customerName\\":"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"张三\\",\\"items\\":[{\\"productId\\":1,"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"quantity\\":2}]}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      'data: [DONE]\n\n',
    ]);
    const client = createDeepSeekClient({ ...baseOptions, fetchImpl: fetchReturning(text, 9) });

    const result = await client.streamChat({ messages: [] });

    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0].id).toBe('call_1');
    expect(result.toolCalls[0].function.name).toBe('purchase');
    expect(JSON.parse(result.toolCalls[0].function.arguments)).toEqual({
      customerName: '张三',
      items: [{ productId: 1, quantity: 2 }],
    });
    expect(result.finishReason).toBe('tool_calls');
  });

  it('应忽略脏数据行、空行与 [DONE]，不中断流', async () => {
    const text = sseText([
      '\n\n',
      ': keep-alive\n\n',
      'data: {不是合法JSON}\n\n',
      'data: {"choices":[{"delta":{"content":"正常"}}]}\n\n',
      'data: {"choices":[]}\n\n',
      'data: [DONE]\n\n',
    ]);
    const client = createDeepSeekClient({ ...baseOptions, fetchImpl: fetchReturning(text, 3) });

    const result = await client.streamChat({ messages: [] });
    expect(result.content).toBe('正常');
  });

  it('应过滤 name 为空的工具调用分片', async () => {
    const text = sseText([
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{}"}}]}}]}\n\n',
      'data: [DONE]\n\n',
    ]);
    const client = createDeepSeekClient({ ...baseOptions, fetchImpl: fetchReturning(text) });

    const result = await client.streamChat({ messages: [] });
    expect(result.toolCalls).toEqual([]);
  });
});

describe('createDeepSeekClient - 异常处理', () => {
  it('非 2xx 应抛出带状态码与响应片段的 LlmApiError', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse('{"error":{"message":"invalid api key"}}', 401, 'Unauthorized'),
    ) as unknown as typeof fetch;
    const client = createDeepSeekClient({ ...baseOptions, fetchImpl });

    await expect(client.streamChat({ messages: [] })).rejects.toMatchObject({
      name: 'LlmApiError',
      status: 401,
      bodySnippet: expect.stringContaining('invalid api key'),
    });
  });

  it('响应体为空时应抛出 LlmApiError', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 200 })) as unknown as typeof fetch;
    const client = createDeepSeekClient({ ...baseOptions, fetchImpl });

    await expect(client.streamChat({ messages: [] })).rejects.toThrowError(/空响应体/);
  });

  it('网络错误应被包装为 LlmApiError', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    const client = createDeepSeekClient({ ...baseOptions, fetchImpl });

    await expect(client.streamChat({ messages: [] })).rejects.toThrowError(/调用大模型失败/);
  });

  it('超时应抛出超时错误', async () => {
    // 该 fetch 会一直挂起，直到信号被中止
    const fetchImpl = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        }),
    ) as unknown as typeof fetch;

    const client = createDeepSeekClient({ ...baseOptions, timeoutMs: 30, fetchImpl });

    await expect(client.streamChat({ messages: [] })).rejects.toThrowError(/请求超时/);
  });

  it('外部取消应抛出取消错误', async () => {
    const fetchImpl = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        }),
    ) as unknown as typeof fetch;

    const client = createDeepSeekClient({ ...baseOptions, timeoutMs: 5000, fetchImpl });
    const controller = new AbortController();
    const promise = client.streamChat({ messages: [], signal: controller.signal });
    controller.abort();

    await expect(promise).rejects.toThrowError(/请求已被取消/);
  });

  it('应保留 LlmApiError 的原始类型（不被二次包装）', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse('boom', 500, 'Internal Server Error')) as unknown as typeof fetch;
    const client = createDeepSeekClient({ ...baseOptions, fetchImpl });

    const error = await client.streamChat({ messages: [] }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LlmApiError);
    expect((error as LlmApiError).status).toBe(500);
  });
});
