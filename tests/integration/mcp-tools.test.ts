/**
 * 集成测试：MCP 工具接口（内存传输）与领域服务链路。
 *
 * 说明：使用 SDK 官方 InMemoryTransport 直接连接 MCP Client 与 Server，
 * 走完整的 JSON-RPC + zod 参数校验链路，但不占用端口，适合作为"服务接口级"集成测试。
 *
 * 覆盖：
 * - tools/list 工具清单与 JSON Schema；
 * - tools/call 正向调用（商品 / 库存 / 订单 / 下单）；
 * - 协议层参数校验（负数、字符串、缺参）；
 * - 业务错误以 isError 返回；
 * - 多工具调用后的数据一致性。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../../mcp-shopping-assistant-server/src/mcp-server-tools.js';
import { ShoppingService } from '../../mcp-shopping-assistant-server/src/services/inventory-service.js';
import type { Inventory, Product } from '../../mcp-shopping-assistant-server/src/types/index.js';

/** 测试种子数据 */
const PRODUCTS: Product[] = [
  { id: 1, name: '商品A', price: 100, description: 'A' },
  { id: 2, name: '商品B', price: 50, description: 'B' },
];
const INVENTORY: Inventory[] = [
  { productId: 1, quantity: 10 },
  { productId: 2, quantity: 1 },
];

/** 从 MCP 工具返回体中提取文本并解析为 JSON */
function parseToolContent(result: unknown): unknown {
  const content = (result as { content?: Array<{ type: string; text: string }> }).content;
  const textBlock = content?.find((block) => block.type === 'text');
  if (!textBlock) throw new Error('工具返回体缺少 text 内容块');
  return JSON.parse(textBlock.text);
}

describe('MCP 工具集成', () => {
  let service: ShoppingService;
  // 使用工厂返回类型，确保与子包内安装的 SDK 版本类型完全一致
  let server: ReturnType<typeof createMcpServer>;
  let client: Client;

  beforeEach(async () => {
    service = new ShoppingService({ products: PRODUCTS, inventory: INVENTORY });
    server = createMcpServer(service);
    client = new Client({ name: 'integration-test-client', version: '1.0.0' });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
  });

  it('tools/list 应返回 4 个工具及其入参 Schema', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name).sort();

    expect(names).toEqual(['getInventory', 'getOrders', 'getProducts', 'purchase']);

    const purchase = tools.find((tool) => tool.name === 'purchase')!;
    expect(purchase.description).toBe('购买商品');
    const schema = purchase.inputSchema as {
      type: string;
      properties: Record<string, unknown>;
      required: string[];
    };
    expect(schema.type).toBe('object');
    expect(Object.keys(schema.properties).sort()).toEqual(['customerName', 'items']);
    expect(schema.required.sort()).toEqual(['customerName', 'items']);
  });

  it('getProducts 应返回商品列表', async () => {
    const result = await client.callTool({ name: 'getProducts', arguments: {} });
    const products = parseToolContent(result) as Product[];

    expect(products).toHaveLength(2);
    expect(products[0]).toEqual(PRODUCTS[0]);
  });

  it('getInventory 应返回库存并附带商品详情', async () => {
    const result = await client.callTool({ name: 'getInventory', arguments: {} });
    const inventory = parseToolContent(result) as Inventory[];

    expect(inventory[0]).toMatchObject({ productId: 1, quantity: 10, product: { name: '商品A' } });
  });

  it('purchase 正向流程：下单成功后库存与订单同步更新', async () => {
    const purchaseResult = await client.callTool({
      name: 'purchase',
      arguments: { customerName: '张三', items: [{ productId: 1, quantity: 2 }] },
    });

    const order = parseToolContent(purchaseResult) as { id: number; totalAmount: number };
    expect(order.id).toBe(1);
    expect(order.totalAmount).toBe(200);

    const inventory = parseToolContent(
      await client.callTool({ name: 'getInventory', arguments: {} }),
    ) as Inventory[];
    expect(inventory.find((item) => item.productId === 1)?.quantity).toBe(8);

    const orders = parseToolContent(await client.callTool({ name: 'getOrders', arguments: {} })) as unknown[];
    expect(orders).toHaveLength(1);
  });

  it('purchase 库存不足时应返回 isError 且不扣减库存', async () => {
    const result = (await client.callTool({
      name: 'purchase',
      arguments: { customerName: '张三', items: [{ productId: 2, quantity: 5 }] },
    })) as { isError?: boolean; content: Array<{ text: string }> };

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('库存不足');

    const inventory = parseToolContent(
      await client.callTool({ name: 'getInventory', arguments: {} }),
    ) as Inventory[];
    expect(inventory.find((item) => item.productId === 2)?.quantity).toBe(1);
  });

  it('purchase 未知商品应返回 isError', async () => {
    const result = (await client.callTool({
      name: 'purchase',
      arguments: { customerName: '张三', items: [{ productId: 999, quantity: 1 }] },
    })) as { isError?: boolean; content: Array<{ text: string }> };

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('不存在');
  });

  it('协议层应拒绝负数数量（zod 校验）', async () => {
    // SDK 1.32 起，协议层参数校验失败以 isError 结果返回（而非 Promise reject），
    // 关键断言是"请求被拒绝且库存不受影响"
    const result = (await client.callTool({
      name: 'purchase',
      arguments: { customerName: '张三', items: [{ productId: 1, quantity: -1 }] },
    })) as { isError?: boolean; content: Array<{ text: string }> };

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Invalid arguments');
    const inventory = await service.getInventory();
    expect(inventory.find((item) => item.productId === 1)?.quantity).toBe(10);
  });

  it('协议层应拒绝字符串类型的 productId', async () => {
    const result = (await client.callTool({
      name: 'purchase',
      arguments: { customerName: '张三', items: [{ productId: '1', quantity: 1 }] },
    })) as { isError?: boolean; content: Array<{ text: string }> };

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Invalid arguments');
  });

  it('协议层应拒绝缺少 customerName 的请求', async () => {
    const result = (await client.callTool({
      name: 'purchase',
      arguments: { items: [{ productId: 1, quantity: 1 }] },
    })) as { isError?: boolean; content: Array<{ text: string }> };

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Invalid arguments');
  });

  it('协议层应拒绝空 items 数组', async () => {
    const result = (await client.callTool({
      name: 'purchase',
      arguments: { customerName: '张三', items: [] },
    })) as { isError?: boolean; content: Array<{ text: string }> };

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Invalid arguments');
  });

  it('连续下单应使用递增订单号', async () => {
    await client.callTool({
      name: 'purchase',
      arguments: { customerName: 'A', items: [{ productId: 1, quantity: 1 }] },
    });
    const second = parseToolContent(
      await client.callTool({
        name: 'purchase',
        arguments: { customerName: 'B', items: [{ productId: 1, quantity: 1 }] },
      }),
    ) as { id: number };

    expect(second.id).toBe(2);
  });
});
