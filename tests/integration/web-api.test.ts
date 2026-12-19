/**
 * 集成测试：Web 客户端 API（supertest，依赖注入桩）。
 *
 * 覆盖：
 * - GET /api/tools 正常 / 依赖不可用（503）；
 * - POST /api/call-tool 参数校验（空名、非法名、非对象参数）、未注册工具（404）、执行失败（502）；
 * - POST /api/chat_sse 流式事件顺序与错误处理；
 * - POST /api/chat 非流式响应；
 * - 静态资源与 404、请求体超限（413）、安全响应头。
 */
import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createWebServerApp } from '../../mcp-shopping-assistant-client/src/web-server.js';
import { silentLogger } from '../../mcp-shopping-assistant-client/src/logger.js';
import type { AgentEvent, OpenAiToolDefinition } from '../../mcp-shopping-assistant-client/src/types.js';

/** 工具定义桩 */
const TOOLS: OpenAiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'getProducts',
      description: '获取商品',
      parameters: { type: 'object', properties: {} },
    },
  },
];

/** 构造测试应用 */
function createApp(overrides: Partial<Parameters<typeof createWebServerApp>[0]> = {}) {
  const getTools = vi.fn(async () => TOOLS);
  const callTool = vi.fn(async () => ({ content: [{ type: 'text', text: '[]' }] }));
  const chat = vi.fn(async ({ emit }: { emit: (event: AgentEvent) => void }) => {
    emit({ type: 'thinking_update', content: '思考中' });
    emit({ type: 'text_delta', content: '你好' });
    emit({
      type: 'tool_call_result',
      data: { id: 'call_1', name: 'getProducts', args: {}, result: '[]' },
    });
    return { text: '你好' };
  });

  const app = createWebServerApp({
    getTools,
    callTool,
    chat,
    logger: silentLogger,
    ...overrides,
  });

  return { app, getTools, callTool, chat };
}

/** 解析 NDJSON 响应体 */
function parseNdjson(text: string): Array<Record<string, unknown>> {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('Web API - 工具列表', () => {
  it('GET /api/tools 应返回工具定义', async () => {
    const { app } = createApp();
    const response = await request(app).get('/api/tools').expect(200);

    expect(response.body.tools).toEqual(TOOLS);
  });

  it('MCP 不可用时 GET /api/tools 应返回 503', async () => {
    const { app } = createApp({
      getTools: vi.fn(async () => {
        throw new Error('连接 MCP 服务失败');
      }),
    });

    const response = await request(app).get('/api/tools').expect(503);
    expect(response.body.error).toContain('MCP 服务暂不可用');
  });
});

describe('Web API - 直接调用工具', () => {
  it('工具名为空应返回 400', async () => {
    const { app, callTool } = createApp();
    const response = await request(app).post('/api/call-tool').send({ name: '' }).expect(400);

    expect(response.body.error).toContain('不能为空');
    expect(callTool).not.toHaveBeenCalled();
  });

  it.each(['../etc/passwd', 'purchase; rm -rf /', '__proto__', '1abc'])(
    '非法工具名 %s 应返回 400',
    async (name) => {
      const { app, callTool } = createApp();
      await request(app).post('/api/call-tool').send({ name }).expect(400);
      expect(callTool).not.toHaveBeenCalled();
    },
  );

  it('args 非对象应返回 400', async () => {
    const { app } = createApp();
    const response = await request(app)
      .post('/api/call-tool')
      .send({ name: 'getProducts', args: 'not-object' })
      .expect(400);

    expect(response.body.error).toContain('JSON 对象');
  });

  it('未注册的工具应返回 404', async () => {
    const { app, callTool } = createApp();
    const response = await request(app).post('/api/call-tool').send({ name: 'hackTool' }).expect(404);

    expect(response.body.error).toContain('工具不存在');
    expect(callTool).not.toHaveBeenCalled();
  });

  it('工具调用成功应返回结果', async () => {
    const { app, callTool } = createApp();
    const response = await request(app)
      .post('/api/call-tool')
      .send({ name: 'getProducts', args: { page: 1 } })
      .expect(200);

    expect(callTool).toHaveBeenCalledWith('getProducts', { page: 1 });
    expect(response.body.result).toEqual({ content: [{ type: 'text', text: '[]' }] });
  });

  it('工具执行异常应返回 502 且不泄露堆栈', async () => {
    const { app } = createApp({
      callTool: vi.fn(async () => {
        throw new Error('上游服务超时');
      }),
    });

    const response = await request(app).post('/api/call-tool').send({ name: 'getProducts' }).expect(502);

    expect(response.body.message).toBe('上游服务超时');
    expect(JSON.stringify(response.body)).not.toContain('at ');
  });
});

describe('Web API - 流式聊天', () => {
  it('消息为空应返回 400', async () => {
    const { app, chat } = createApp();
    const response = await request(app).post('/api/chat_sse').send({ message: '   ' }).expect(400);

    expect(response.body.error).toContain('消息不能为空');
    expect(chat).not.toHaveBeenCalled();
  });

  it('应输出 stream_start → 增量 → stream_end 的 NDJSON 事件', async () => {
    const { app } = createApp();
    const response = await request(app)
      .post('/api/chat_sse')
      .send({ message: '你好', history: [] })
      .expect(200);

    expect(response.headers['content-type']).toContain('application/x-ndjson');

    const events = parseNdjson(response.text);
    expect(events[0]).toEqual({ type: 'stream_start' });
    expect(events[1]).toMatchObject({ type: 'thinking_update' });
    expect(events.some((event) => event.type === 'text_delta' && event.content === '你好')).toBe(true);
    expect(events.some((event) => event.type === 'tool_call_result')).toBe(true);
    expect(events[events.length - 1]).toEqual({ type: 'stream_end' });
  });

  it('chat 处理器抛错时应在流中输出 error + stream_end', async () => {
    const { app } = createApp({
      chat: vi.fn(async () => {
        throw new Error('模型限流');
      }),
    });

    const response = await request(app).post('/api/chat_sse').send({ message: '你好' }).expect(200);
    const events = parseNdjson(response.text);

    expect(events.some((event) => event.type === 'error' && event.message === '模型限流')).toBe(true);
    expect(events[events.length - 1]).toEqual({ type: 'stream_end' });
  });

  it('超长消息应返回 400', async () => {
    const { app } = createApp();
    const response = await request(app)
      .post('/api/chat_sse')
      .send({ message: 'a'.repeat(4001) })
      .expect(400);

    expect(response.body.error).toContain('消息长度');
  });

  it('history 非数组时应按空历史处理（不崩溃）', async () => {
    const { app, chat } = createApp();
    await request(app).post('/api/chat_sse').send({ message: '你好', history: 'bad' }).expect(200);

    expect(chat).toHaveBeenCalledWith(expect.objectContaining({ history: [] }));
  });
});

describe('Web API - 非流式聊天', () => {
  it('应返回 response 与 toolCalls', async () => {
    const { app } = createApp();
    const response = await request(app).post('/api/chat').send({ message: '你好' }).expect(200);

    expect(response.body.response).toBe('你好');
    expect(response.body.toolCalls).toHaveLength(1);
  });

  it('消息为空应返回 400', async () => {
    const { app } = createApp();
    await request(app).post('/api/chat').send({}).expect(400);
  });

  it('chat 抛错应返回 500', async () => {
    const { app } = createApp({
      chat: vi.fn(async () => {
        throw new Error('内部错误');
      }),
    });

    const response = await request(app).post('/api/chat').send({ message: '你好' }).expect(500);
    expect(response.body.error).toBe('内部错误');
  });
});

describe('Web API - 静态资源与安全', () => {
  it('GET / 应返回首页 HTML', async () => {
    const { app } = createApp();
    const response = await request(app).get('/').expect(200);
    expect(response.headers['content-type']).toContain('text/html');
  });

  it('未知 API 路径应返回 404', async () => {
    const { app } = createApp();
    await request(app).get('/api/unknown').expect(404);
  });

  it('应设置安全响应头并隐藏 X-Powered-By', async () => {
    const { app } = createApp();
    const response = await request(app).get('/api/tools').expect(200);

    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['referrer-policy']).toBe('no-referrer');
    expect(response.headers['x-powered-by']).toBeUndefined();
  });

  it('请求体超过 256KB 应返回 413', async () => {
    const { app } = createApp();
    const response = await request(app)
      .post('/api/chat')
      .set('Content-Type', 'application/json')
      .send({ message: 'a'.repeat(300 * 1024) })
      .expect(413);

    expect(response.body.error).toContain('请求体过大');
  });

  it('静态目录外的路径穿越应被阻止', async () => {
    const { app } = createApp();
    const response = await request(app).get('/../package.json');
    // 无论 400/404，都绝不能返回 package.json 内容
    expect([400, 404]).toContain(response.status);
    expect(JSON.stringify(response.body)).not.toContain('devDependencies');
  });
});
