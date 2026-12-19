/**
 * 集成测试：服务端 HTTP 接口（真实端口 + supertest + MCP SSE 客户端）。
 *
 * 覆盖：
 * - /health 健康检查；
 * - 404 / 400 / 404 会话校验 / 413 请求体限制；
 * - CORS 头；
 * - 完整的 SSE 会话：真实 MCP SDK Client 通过 HTTP 连接，listTools + callTool；
 * - 多客户端并发回归测试（历史缺陷：共享 McpServer 导致消息串台）。
 */
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { startServer, type StartedServer } from '../../mcp-shopping-assistant-server/src/app.js';
import { silentLogger } from '../../mcp-shopping-assistant-server/src/logger.js';
import { ShoppingService } from '../../mcp-shopping-assistant-server/src/services/inventory-service.js';
import type { ServerConfig } from '../../mcp-shopping-assistant-server/src/config.js';

/** 测试专用配置：随机端口、静默日志、较小的消息体积上限 */
const TEST_CONFIG: ServerConfig = {
  port: 0,
  allowedOrigins: ['http://localhost:3000'],
  logLevel: 'silent',
  heartbeatIntervalMs: 60_000,
  maxMessageBytes: 1024,
  serverInfo: { name: 'test-server', version: '0.0.1' },
};

describe('服务端 HTTP 接口', () => {
  let started: StartedServer;
  let baseUrl: string;

  beforeAll(async () => {
    started = await startServer({
      config: TEST_CONFIG,
      logger: silentLogger,
      service: new ShoppingService(),
    });
    const { port } = started.server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await started.close();
  });

  it('GET /health 应返回健康状态', async () => {
    const response = await request(baseUrl).get('/health').expect(200);

    expect(response.body).toMatchObject({
      status: 'ok',
      name: 'test-server',
      version: '0.0.1',
      connections: 0,
    });
    expect(typeof response.body.uptime).toBe('number');
  });

  it('未知路径应返回 404 JSON', async () => {
    const response = await request(baseUrl).get('/not-exist').expect(404);
    expect(response.body).toEqual({ error: '接口不存在', path: '/not-exist' });
  });

  it('POST /messages 缺少 sessionId 应返回 400', async () => {
    const response = await request(baseUrl)
      .post('/messages')
      .send({ jsonrpc: '2.0', id: 1, method: 'ping' })
      .expect(400);

    expect(response.body.error).toContain('缺少 sessionId');
  });

  it('POST /messages sessionId 不存在应返回 404', async () => {
    const response = await request(baseUrl)
      .post('/messages?sessionId=not-exist')
      .send({ jsonrpc: '2.0', id: 1, method: 'ping' })
      .expect(404);

    expect(response.body.error).toContain('会话不存在');
  });

  it('超过体积上限的请求应返回 413', async () => {
    // maxMessageBytes = 1024，这里发送约 2KB
    const response = await request(baseUrl)
      .post('/messages?sessionId=whatever')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ payload: 'x'.repeat(2048) }))
      .expect(413);

    expect(response.body.error).toContain('请求体过大');
  });

  it('CORS 应返回配置允许的来源', async () => {
    const response = await request(baseUrl)
      .get('/health')
      .set('Origin', 'http://localhost:3000')
      .expect(200);

    expect(response.headers['access-control-allow-origin']).toBe('http://localhost:3000');
  });

  it('应隐藏 X-Powered-By 指纹', async () => {
    const response = await request(baseUrl).get('/health');
    expect(response.headers['x-powered-by']).toBeUndefined();
  });
});

describe('服务端 SSE 会话（真实 MCP 客户端）', () => {
  let started: StartedServer;
  let baseUrl: string;

  beforeAll(async () => {
    started = await startServer({
      config: { ...TEST_CONFIG, maxMessageBytes: 1024 * 1024 },
      logger: silentLogger,
      service: new ShoppingService(),
    });
    const { port } = started.server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await started.close();
  });

  /** 建立一个新的 MCP SSE 客户端 */
  async function connect(): Promise<Client> {
    const client = new Client({ name: 'sse-integration-test', version: '1.0.0' });
    await client.connect(new SSEClientTransport(new URL(`${baseUrl}/sse`)));
    return client;
  }

  it('应能通过 SSE 获取工具并调用 getProducts', async () => {
    const client = await connect();
    try {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(4);

      const result = (await client.callTool({ name: 'getProducts', arguments: {} })) as {
        content: Array<{ text: string }>;
      };
      const products = JSON.parse(result.content[0].text) as unknown[];
      expect(products).toHaveLength(14);
    } finally {
      await client.close();
    }
  });

  it('两个客户端并发调用应各自拿到正确结果（多连接回归）', async () => {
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

      // 健康检查应反映 2 个活跃连接
      const health = await request(baseUrl).get('/health').expect(200);
      expect(health.body.connections).toBe(2);
    } finally {
      await Promise.all([clientA.close(), clientB.close()]);
    }
  });

  it('SSE 客户端下单后可通过 getOrders 查询到订单', async () => {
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
});
