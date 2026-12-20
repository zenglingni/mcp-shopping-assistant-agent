/**
 * 性能专项测试。
 *
 * 说明：性能断言只用于"发现数量级劣化"（如 O(n²)、意外阻塞、连接泄漏），
 * 阈值设置得较为宽松，避免在 CI 机器抖动时产生误报。
 *
 * 覆盖指标：
 * - MCP 工具调用延迟（P50 / P95）与吞吐；
 * - HTTP /health 并发响应能力；
 * - Agent 两轮工具调用的端到端耗时；
 * - 长循环下的内存增长（粗粒度泄漏探测）。
 */
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { startServer, type StartedServer } from '../../mcp-shopping-assistant-server/src/app.js';
import { silentLogger } from '../../mcp-shopping-assistant-server/src/logger.js';
import { ShoppingService } from '../../mcp-shopping-assistant-server/src/services/inventory-service.js';
import { createMcpServer } from '../../mcp-shopping-assistant-server/src/mcp-server-tools.js';
import { createShoppingAgent } from '../../mcp-shopping-assistant-client/src/agent/shopping-agent.js';
import { createFakeLlm } from '../fixtures/fake-llm.js';

/** 计算分位数 */
function percentile(values: number[], ratio: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.floor(sorted.length * ratio));
  return sorted[index];
}

/** 平均值 */
const average = (values: number[]): number => values.reduce((sum, value) => sum + value, 0) / values.length;

describe('性能 - MCP 工具调用', () => {
  let service: ShoppingService;
  let server: ReturnType<typeof createMcpServer>;
  let client: Client;

  beforeAll(async () => {
    service = new ShoppingService();
    server = createMcpServer(service);
    client = new Client({ name: 'perf-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  });

  afterAll(async () => {
    await client.close();
    await server.close();
  });

  it('PERF-01 50 次 getProducts 调用：P95 < 200ms', async () => {
    const durations: number[] = [];
    for (let index = 0; index < 50; index += 1) {
      const start = performance.now();
      await client.callTool({ name: 'getProducts', arguments: {} });
      durations.push(performance.now() - start);
    }

    const p95 = percentile(durations, 0.95);
    expect(p95).toBeLessThan(200);
    // 平均值应在个位数毫秒级（这里放宽到 100ms）
    expect(average(durations)).toBeLessThan(100);
  });

  it('PERF-02 20 次并发查询应在 1.5s 内完成', async () => {
    const start = performance.now();
    await Promise.all(
      Array.from({ length: 20 }, () => client.callTool({ name: 'getInventory', arguments: {} })),
    );
    const elapsed = performance.now() - start;

    expect(elapsed).toBeLessThan(1500);
  });

  it('PERF-03 50 次下单（库存充足）总耗时 < 2s 且无数据错乱', async () => {
    const start = performance.now();
    for (let index = 0; index < 50; index += 1) {
      await client.callTool({
        name: 'purchase',
        arguments: { customerName: `客户${index}`, items: [{ productId: 1, quantity: 1 }] },
      });
    }
    const elapsed = performance.now() - start;

    expect(elapsed).toBeLessThan(2000);
    const orders = (await service.getOrders()).length;
    expect(orders).toBe(50);
  });
});

describe('性能 - HTTP 并发', () => {
  let started: StartedServer;
  let baseUrl: string;

  beforeAll(async () => {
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
        serverInfo: { name: 'perf-server', version: '1.0.0' },
      },
      logger: silentLogger,
      service: new ShoppingService(),
    });
    const { port } = started.server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await started.close();
  });

  it('PERF-04 30 个并发 /health 请求：P95 < 500ms', async () => {
    const durations = await Promise.all(
      Array.from({ length: 30 }, async () => {
        const start = performance.now();
        const response = await fetch(`${baseUrl}/health`);
        expect(response.status).toBe(200);
        return performance.now() - start;
      }),
    );

    expect(percentile(durations, 0.95)).toBeLessThan(500);
  });

  it('PERF-05 100 次串行 /health 请求平均耗时 < 50ms', async () => {
    const durations: number[] = [];
    for (let index = 0; index < 100; index += 1) {
      const start = performance.now();
      await fetch(`${baseUrl}/health`);
      durations.push(performance.now() - start);
    }

    expect(average(durations)).toBeLessThan(50);
  });
});

describe('性能 - Agent 编排', () => {
  it('PERF-06 两轮工具调用（含 100 次迭代）平均耗时 < 50ms/次', async () => {
    const durations: number[] = [];

    for (let index = 0; index < 100; index += 1) {
      const llm = createFakeLlm([
        {
          toolCalls: [
            { id: 'call_1', type: 'function', function: { name: 'getProducts', arguments: '{}' } },
          ],
        },
        { content: '完成' },
      ]);
      const agent = createShoppingAgent({
        llm,
        tools: [{ type: 'function', function: { name: 'getProducts' } }],
        callTool: async () => ({ ok: true }),
        logger: silentLogger,
      });

      const start = performance.now();
      await agent.chat({ message: '查询商品' });
      durations.push(performance.now() - start);
    }

    expect(percentile(durations, 0.95)).toBeLessThan(100);
    expect(average(durations)).toBeLessThan(50);
  });

  it('PERF-07 长循环下堆内存增长应小于 100MB（粗粒度泄漏探测）', async () => {
    // 强制 GC 不可用，这里退化为观察 heapUsed 增长量
    const before = process.memoryUsage().heapUsed;

    for (let index = 0; index < 300; index += 1) {
      const service = new ShoppingService();
      await service.createPurchase('A', [{ productId: 1, quantity: 1 }]);
      await service.getOrders();
      await service.getInventory();
    }

    const growth = process.memoryUsage().heapUsed - before;
    expect(growth).toBeLessThan(100 * 1024 * 1024);
  });
});
