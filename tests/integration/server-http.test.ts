/**
 * 集成测试：服务端 HTTP 接口（真实端口 + supertest + 真实 MCP Streamable HTTP 客户端）。
 *
 * 覆盖：
 * - /health 健康检查与传输能力自描述；
 * - 404 / CORS / 安全响应头 / Origin 白名单；
 * - 请求体大小限制与非法 JSON 的协议化错误；
 * - 完整 MCP 会话：真实 SDK Client 完成 listTools + callTool；
 * - 多客户端并发回归（历史缺陷：共享 McpServer 导致消息串台）。
 */
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startServer, type StartedServer } from '../../mcp-shopping-assistant-server/src/app.js';
import { silentLogger } from '../../mcp-shopping-assistant-server/src/logger.js';
import { ShoppingService } from '../../mcp-shopping-assistant-server/src/services/inventory-service.js';
import type { ServerConfig } from '../../mcp-shopping-assistant-server/src/config.js';

/** 测试专用配置：随机端口、静默日志、允许指定来源 */
const TEST_CONFIG: ServerConfig = {
  port: 0,
  allowedOrigins: ['http://localhost:3000'],
  logLevel: 'silent',
  mcpEndpoint: '/mcp',
  keepAliveIntervalMs: 60_000,
  maxMessageBytes: 1024 * 1024,
  sessionIdleTimeoutMs: 60_000,
  maxSessions: 100,
  enableJsonResponse: false,
  serverInfo: { name: 'test-server', version: '0.0.1' },
};

/** 构造一个已启动的测试服务 */
async function launch(config: Partial<ServerConfig> = {}): Promise<StartedServer> {
  return startServer({
    config: { ...TEST_CONFIG, ...config },
    logger: silentLogger,
    service: new ShoppingService(),
  });
}

/** 从 StartedServer 中取出可访问的基地址 */
function baseUrlOf(started: StartedServer): string {
  const { port } = started.server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

describe('服务端 HTTP 基础接口', () => {
  let started: StartedServer;
  let baseUrl: string;

  beforeAll(async () => {
    started = await launch();
    baseUrl = baseUrlOf(started);
  });

  afterAll(async () => {
    await started.close();
  });

  it('GET /health 应返回健康状态与传输能力', async () => {
    const response = await request(baseUrl).get('/health').expect(200);

    expect(response.body).toMatchObject({
      status: 'ok',
      name: 'test-server',
      version: '0.0.1',
      connections: 0,
      sessions: 0,
      transport: 'streamable-http',
      endpoint: '/mcp',
    });
    expect(typeof response.body.uptime).toBe('number');
  });

  it('未知路径应返回 404 JSON', async () => {
    const response = await request(baseUrl).get('/not-exist').expect(404);
    expect(response.body).toEqual({ error: '接口不存在', path: '/not-exist' });
  });

  it('旧版 SSE 端点应已下线并返回 404', async () => {
    await request(baseUrl).get('/sse').expect(404);
    await request(baseUrl).post('/messages?sessionId=x').expect(404);
  });

  it('CORS 应返回配置允许的来源，并暴露会话响应头', async () => {
    const response = await request(baseUrl)
      .get('/health')
      .set('Origin', 'http://localhost:3000')
      .expect(200);

    expect(response.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    expect(response.headers['access-control-expose-headers']).toContain('Mcp-Session-Id');
  });

  it('应隐藏 X-Powered-By 指纹并返回安全响应头', async () => {
    const response = await request(baseUrl).get('/health');
    expect(response.headers['x-powered-by']).toBeUndefined();
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['referrer-policy']).toBe('no-referrer');
  });

  it('不在白名单内的 Origin 应返回 403（非浏览器无 Origin 时放行）', async () => {
    const response = await request(baseUrl)
      .post('/mcp')
      .set('Origin', 'https://evil.example.com')
      .set('Accept', 'application/json, text/event-stream')
      .set('Content-Type', 'application/json')
      .send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
      .expect(403);

    expect(response.body.error).toMatchObject({ code: -32000, message: '来源不被允许' });
  });

  it('未携带 Content-Type 的 POST 应返回 400（首个请求必须是 initialize）', async () => {
    const response = await request(baseUrl)
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .send('not-json')
      .expect(400);

    expect(response.body.error.code).toBe(-32600);
  });
});

describe('服务端 HTTP 边界与异常', () => {
  it('超过体积上限的请求应返回 413', async () => {
    // maxMessageBytes = 1024，这里发送约 2KB
    const started = await launch({ maxMessageBytes: 1024 });
    try {
      const response = await request(baseUrlOf(started))
        .post('/mcp')
        .set('Accept', 'application/json, text/event-stream')
        .set('Content-Type', 'application/json')
        .send(JSON.stringify({ payload: 'x'.repeat(2048) }))
        .expect(413);

      expect(response.body.error).toMatchObject({ code: -32000, message: '请求体过大' });
    } finally {
      await started.close();
    }
  });

  it('非法 JSON 应返回 JSON-RPC Parse error（-32700）', async () => {
    const started = await launch();
    try {
      const response = await request(baseUrlOf(started))
        .post('/mcp')
        .set('Accept', 'application/json, text/event-stream')
        .set('Content-Type', 'application/json')
        .send('{"jsonrpc":"2.0",')
        .expect(400);

      expect(response.body.error).toMatchObject({ code: -32700, message: '请求体不是合法 JSON' });
    } finally {
      await started.close();
    }
  });
});

describe('服务端 MCP 会话（真实 Streamable HTTP 客户端）', () => {
  let started: StartedServer;
  let baseUrl: string;

  beforeAll(async () => {
    started = await launch();
    baseUrl = baseUrlOf(started);
  });

  afterAll(async () => {
    await started.close();
  });

  /** 建立一个新的 MCP Streamable HTTP 客户端 */
  async function connect(): Promise<Client> {
    const client = new Client({ name: 'streamable-integration-test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`)));
    return client;
  }

  it('应能获取工具并调用 getProducts', async () => {
    const client = await connect();
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual([
        'getInventory',
        'getOrders',
        'getProducts',
        'purchase',
      ]);

      const result = (await client.callTool({ name: 'getProducts', arguments: {} })) as {
        content: Array<{ text: string }>;
      };
      const products = JSON.parse(result.content[0].text) as unknown[];
      expect(products).toHaveLength(14);
    } finally {
      await client.close();
    }
  });

  it('两个客户端并发调用应各自拿到正确结果（多会话隔离回归）', async () => {
    const [clientA, clientB] = await Promise.all([connect(), connect()]);
    try {
      // 交错调用，验证不会把 A 的结果发给 B
      const [resultA, resultB] = await Promise.all([
        clientA.callTool({ name: 'getInventory', arguments: {} }),
        clientB.callTool({ name: 'getOrders', arguments: {} }),
      ]);

      const inventory = JSON.parse((resultA as { content: Array<{ text: string }> }).content[0].text) as unknown[];
      const orders = JSON.parse((resultB as { content: Array<{ text: string }> }).content[0].text) as unknown[];

      // 库存是数组，订单初始为空数组：若消息串台，这两个结果的类型/内容会错位
      expect(inventory.length).toBeGreaterThan(0);
      expect(orders).toEqual([]);

      // 健康检查应反映多个活跃会话（会话关闭由客户端异步 DELETE 完成，允许短暂残留）
      const health = await request(baseUrl).get('/health').expect(200);
      expect(health.body.connections).toBeGreaterThanOrEqual(2);
    } finally {
      await Promise.all([clientA.close(), clientB.close()]);
    }
  });

  it('会话客户端下单后可通过 getOrders 查询到订单', async () => {
    const client = await connect();
    try {
      await client.callTool({
        name: 'purchase',
        arguments: { customerName: '集成测试客户', items: [{ productId: 3, quantity: 1 }] },
      });

      const result = (await client.callTool({ name: 'getOrders', arguments: {} })) as {
        content: Array<{ text: string }>;
      };
      const orders = JSON.parse(result.content[0].text) as Array<{ customerName: string }>;
      expect(orders.some((order) => order.customerName === '集成测试客户')).toBe(true);
    } finally {
      await client.close();
    }
  });

  it('业务失败应返回 isError 语义而不是断开会话', async () => {
    const client = await connect();
    try {
      const result = (await client.callTool({
        name: 'purchase',
        arguments: { customerName: '库存不足客户', items: [{ productId: 2, quantity: 999 }] },
      })) as { isError?: boolean; content: Array<{ text: string }> };

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('库存不足');

      // 会话仍然可用，且失败请求没有产生订单
      const orders = (await client.callTool({ name: 'getOrders', arguments: {} })) as {
        content: Array<{ text: string }>;
      };
      const orderList = JSON.parse(orders.content[0].text) as Array<{ customerName: string }>;
      expect(orderList.some((order) => order.customerName === '库存不足客户')).toBe(false);
    } finally {
      await client.close();
    }
  });
});
