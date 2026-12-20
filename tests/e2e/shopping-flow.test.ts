/**
 * 端到端测试：完整业务闭环（真实 HTTP + 真实 MCP + Mock DeepSeek）。
 *
 * 链路：
 *   浏览器/HTTP → Web 层 → Agent → DeepSeek(流式 SSE) → MCP 工具调用 → 订单落库
 *
 * 使用本地 Mock DeepSeek 替代真实模型，保证测试离线、确定性、零成本，
 * 同时真实经过 HTTP + MCP Streamable HTTP 传输（DeepSeek 侧为 SSE 流），
 * 覆盖流式解析与工具调用分片合并。
 */
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { startServer, type StartedServer } from '../../mcp-shopping-assistant-server/src/app.js';
import { silentLogger } from '../../mcp-shopping-assistant-server/src/logger.js';
import { ShoppingService } from '../../mcp-shopping-assistant-server/src/services/inventory-service.js';
import { connectMcpServer, type McpConnection } from '../../mcp-shopping-assistant-client/src/mcp/connect.js';
import { createDeepSeekClient } from '../../mcp-shopping-assistant-client/src/llm/deepseek-client.js';
import { createShoppingAgent } from '../../mcp-shopping-assistant-client/src/agent/shopping-agent.js';
import { createWebServerApp } from '../../mcp-shopping-assistant-client/src/web-server.js';
import { toOpenAiTools } from '../../mcp-shopping-assistant-client/src/utils.js';
import { startMockDeepSeek } from '../fixtures/mock-deepseek.js';
import type { McpToolDefinition } from '../../mcp-shopping-assistant-client/src/types.js';

/** 解析 NDJSON */
function parseNdjson(text: string): Array<Record<string, unknown>> {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** 从 MCP 工具返回体中解析 JSON */
function parseToolContent(result: unknown): unknown {
  const content = (result as { content?: Array<{ type: string; text: string }> }).content;
  return JSON.parse(content![0].text);
}

describe('端到端：智能商城完整流程', () => {
  let started: StartedServer;
  let service: ShoppingService;
  let mcpUrl: string;

  beforeAll(async () => {
    service = new ShoppingService();
    started = await startServer({
      config: {
        port: 0,
        allowedOrigins: '*',
        logLevel: 'silent',
        mcpEndpoint: '/mcp',
        keepAliveIntervalMs: 60_000,
        maxMessageBytes: 1024 * 1024,
        sessionIdleTimeoutMs: 60_000,
        maxSessions: 100,
        enableJsonResponse: false,
        serverInfo: { name: 'e2e-server', version: '1.0.0' },
      },
      logger: silentLogger,
      service,
    });
    const { port } = started.server.address() as AddressInfo;
    mcpUrl = `http://127.0.0.1:${port}/mcp`;
  });

  beforeEach(() => {
    // 每个用例前重置商城数据，保证用例互不影响
    service.reset();
  });

  afterAll(async () => {
    await started.close();
  });

  /**
   * 组装一条完整的"客户端 → 服务端"链路。
   *
   * @param baseUrl Mock DeepSeek 地址
   */
  async function createPipeline(baseUrl: string): Promise<{
    connection: McpConnection;
    agent: ReturnType<typeof createShoppingAgent>;
    tools: McpToolDefinition[];
    llm: ReturnType<typeof createDeepSeekClient>;
  }> {
    const connection = await connectMcpServer(mcpUrl, { logger: silentLogger });
    const tools = await connection.listTools();
    const llm = createDeepSeekClient({
      apiKey: 'sk-e2e-test',
      baseUrl,
      model: 'deepseek-chat',
      maxTokens: 1024,
      temperature: 0,
      timeoutMs: 10_000,
    });
    const agent = createShoppingAgent({
      llm,
      tools: toOpenAiTools(tools),
      callTool: (name, args) => connection.callTool(name, args),
      logger: silentLogger,
    });
    return { connection, agent, tools, llm };
  }

  it('E2E-01 用户下单：模型决定调用 purchase，订单落库且库存扣减', async () => {
    const mock = await startMockDeepSeek([
      {
        toolCalls: [
          {
            id: 'call_purchase_1',
            name: 'purchase',
            args: { customerName: '张三', items: [{ productId: 1, quantity: 2 }] },
          },
        ],
      },
      { content: '已为您下单，共 2598.00 元。' },
    ]);

    const { connection, agent } = await createPipeline(mock.baseUrl);
    try {
      const events: Array<{ type: string; content?: string }> = [];
      const result = await agent.chat({
        message: '帮我买 2 个商品 1，客户张三',
        emit: (event) => events.push({ type: event.type, content: event.content }),
      });

      // 1. 最终回答
      expect(result.text).toBe('已为您下单，共 2598.00 元。');
      expect(result.rounds).toBe(2);

      // 2. 工具调用记录
      expect(result.toolCalls).toHaveLength(1);
      expect(result.toolCalls[0].name).toBe('purchase');
      expect(result.toolCalls[0].error).toBeUndefined();

      // 3. 通过 MCP 查询订单，验证数据真正落库
      const orders = parseToolContent(await connection.callTool('getOrders', {})) as Array<{
        customerName: string;
        totalAmount: number;
      }>;
      expect(orders).toHaveLength(1);
      expect(orders[0]).toMatchObject({ customerName: '张三', totalAmount: 2598 });

      // 4. 库存已扣减
      const inventory = parseToolContent(await connection.callTool('getInventory', {})) as Array<{
        productId: number;
        quantity: number;
      }>;
      expect(inventory.find((item) => item.productId === 1)?.quantity).toBe(98);

      // 5. 请求协议断言：模型名 / 工具定义 / tool 结果回填
      const firstRequest = mock.requests[0] as {
        model: string;
        tools: Array<{ function: { name: string } }>;
      };
      expect(firstRequest.model).toBe('deepseek-chat');
      expect(firstRequest.tools.map((tool) => tool.function.name)).toContain('purchase');

      const secondRequest = mock.requests[1] as {
        messages: Array<{ role: string; tool_call_id?: string }>;
      };
      const toolMessage = secondRequest.messages.find((message) => message.role === 'tool');
      expect(toolMessage?.tool_call_id).toBe('call_purchase_1');

      // 6. 流式事件
      expect(events.some((event) => event.type === 'tool_call_request')).toBe(true);
      expect(events.some((event) => event.type === 'tool_call_result')).toBe(true);
    } finally {
      await connection.close();
      await mock.close();
    }
  });

  it('E2E-02 Web 层全链路：POST /api/chat_sse 返回流式事件并完成下单', async () => {
    const mock = await startMockDeepSeek([
      {
        toolCalls: [
          {
            id: 'call_purchase_2',
            name: 'purchase',
            args: { customerName: '李四', items: [{ productId: 3, quantity: 1 }] },
          },
        ],
      },
      { content: '下单成功，订单已创建。' },
    ]);

    const { connection, tools, llm } = await createPipeline(mock.baseUrl);
    try {
      const agent = createShoppingAgent({
        llm,
        tools: toOpenAiTools(tools),
        callTool: (name, args) => connection.callTool(name, args),
        logger: silentLogger,
      });

      const app = createWebServerApp({
        getTools: async () => toOpenAiTools(tools),
        callTool: (name, args) => connection.callTool(name, args),
        chat: async ({ message, history, emit }) => {
          const result = await agent.chat({ message, history, emit });
          return { text: result.text };
        },
        logger: silentLogger,
      });

      const response = await request(app)
        .post('/api/chat_sse')
        .send({ message: '买 1 个商品 3，客户李四', history: [] })
        .expect(200);

      const events = parseNdjson(response.text);
      const types = events.map((event) => event.type);

      expect(types[0]).toBe('stream_start');
      expect(types).toContain('tool_call_request');
      expect(types).toContain('tool_call_result');
      expect(types).toContain('text_delta');
      expect(types[types.length - 1]).toBe('stream_end');

      // 工具结果事件应带订单数据
      const toolResult = events.find((event) => event.type === 'tool_call_result');
      expect(JSON.stringify(toolResult?.data)).toContain('totalAmount');

      // 订单确实落库
      const orders = parseToolContent(await connection.callTool('getOrders', {})) as Array<{
        customerName: string;
      }>;
      expect(orders.some((order) => order.customerName === '李四')).toBe(true);
    } finally {
      await connection.close();
      await mock.close();
    }
  });

  it('E2E-03 多轮上下文：第二轮请求应携带第一轮历史', async () => {
    const mock = await startMockDeepSeek([{ content: '第一轮回答：有 14 种商品。' }, { content: '第二轮回答：收到。' }]);

    const { connection, agent } = await createPipeline(mock.baseUrl);
    try {
      const first = await agent.chat({ message: '你们有哪些商品？' });
      expect(first.text).toContain('14 种商品');

      const history = [
        { role: 'user' as const, content: '你们有哪些商品？' },
        { role: 'assistant' as const, content: first.text },
      ];
      const second = await agent.chat({ message: '好的，谢谢', history });
      expect(second.text).toContain('收到');

      // 第二轮请求（第 2 次 fetch）应包含历史消息
      const secondRequest = mock.requests[1] as { messages: Array<{ role: string; content: string }> };
      const contents = secondRequest.messages.map((message) => message.content);
      expect(contents).toContain('你们有哪些商品？');
      expect(contents).toContain(first.text);
    } finally {
      await connection.close();
      await mock.close();
    }
  });

  it('E2E-04 业务异常闭环：库存不足时模型收到错误并给出致歉', async () => {
    const mock = await startMockDeepSeek([
      {
        toolCalls: [
          {
            id: 'call_purchase_3',
            name: 'purchase',
            args: { customerName: '王五', items: [{ productId: 2, quantity: 999 }] },
          },
        ],
      },
      { content: '非常抱歉，该商品库存不足。' },
    ]);

    const { connection, agent } = await createPipeline(mock.baseUrl);
    try {
      const result = await agent.chat({ message: '帮我买 999 个商品 2' });

      expect(result.toolCalls[0].error).toContain('库存不足');
      expect(result.text).toContain('库存不足');

      // 库存未被扣减、订单未生成
      const orders = parseToolContent(await connection.callTool('getOrders', {})) as unknown[];
      expect(orders).toEqual([]);
    } finally {
      await connection.close();
      await mock.close();
    }
  });

  it('E2E-05 模型异常：HTTP 500 时 Web 层输出 error 事件并正常收尾', async () => {
    const mock = await startMockDeepSeek([{ status: 500 }]);

    const { connection, tools, llm } = await createPipeline(mock.baseUrl);
    try {
      const agent = createShoppingAgent({
        llm,
        tools: toOpenAiTools(tools),
        callTool: (name, args) => connection.callTool(name, args),
        logger: silentLogger,
      });

      const app = createWebServerApp({
        getTools: async () => toOpenAiTools(tools),
        callTool: (name, args) => connection.callTool(name, args),
        chat: async ({ message, history, emit }) => {
          const result = await agent.chat({ message, history, emit });
          return { text: result.text };
        },
        logger: silentLogger,
      });

      const response = await request(app).post('/api/chat_sse').send({ message: '你好' }).expect(200);
      const events = parseNdjson(response.text);

      expect(events.some((event) => event.type === 'error')).toBe(true);
      expect(events[events.length - 1]).toEqual({ type: 'stream_end' });
    } finally {
      await connection.close();
      await mock.close();
    }
  });
});
