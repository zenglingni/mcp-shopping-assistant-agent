/**
 * MCP 工具注册模块。
 *
 * 历史缺陷修复：
 * 1. 原实现导出一个模块级 McpServer 单例，SSE 服务端在每次连接时复用同一个实例。
 *    MCP SDK 的 Protocol.connect() 内部只保存"最后一个 transport"，多客户端并发连接时
 *    消息会被错误地路由到最新连接，导致第一个客户端收不到工具结果。
 *    现改为 createMcpServer(service) 工厂：每个 SSE 连接创建独立 McpServer，
 *    但共享同一个 ShoppingService 实例，既保证多客户端隔离，又保证数据一致。
 * 2. purchase 工具的 schema 未限制数量为正整数，负数购买会导致库存增加。
 *    现通过 zod 的 int().positive() 在协议层拦截。
 * 3. 工具执行异常统一返回 isError: true，便于客户端识别失败语义。
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  MAX_CUSTOMER_NAME_LENGTH,
  MAX_ORDER_ITEMS,
  ShoppingService,
  shoppingService,
} from './services/inventory-service.js';

/**
 * 工具返回体：MCP 协议要求 content 为内容块数组。
 *
 * 注意：SDK 的 CallToolResult 类型带 `[key: string]: unknown` 索引签名，
 * 这里显式补上索引签名，避免结构不兼容导致类型报错。
 */
interface ToolTextResult {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

/**
 * 把任意数据序列化为 MCP 文本内容。
 *
 * MCP 传输层只接受字符串内容，因此统一在此处做 JSON 序列化。
 */
function toTextResult(payload: unknown, isError = false): ToolTextResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * 创建 MCP 服务实例并注册全部商城工具。
 *
 * @param service 领域服务实例，默认使用进程内单例（多个连接共享数据）
 * @param serverInfo 服务元信息，默认 1.0.0 版本
 */
export function createMcpServer(
  service: ShoppingService = shoppingService,
  serverInfo: { name: string; version: string } = {
    name: 'mcp-shopping-assistant-server',
    version: '1.0.0',
  },
): McpServer {
  // 注意：McpServer 构造参数只接受 name / version，传入多余字段会导致类型报错
  const server = new McpServer({ name: serverInfo.name, version: serverInfo.version });

  /** 获取所有产品信息 */
  server.tool('getProducts', '获取所有产品信息', {}, async () => {
    const products = await service.getProducts();
    return toTextResult(products);
  });

  /** 获取所有产品的库存信息（含商品详情） */
  server.tool('getInventory', '获取所有产品的库存信息', {}, async () => {
    const inventory = await service.getInventory();
    return toTextResult(inventory);
  });

  /** 获取所有订单信息（按下单时间倒序） */
  server.tool('getOrders', '获取所有订单信息', {}, async () => {
    const orders = await service.getOrders();
    return toTextResult(orders);
  });

  /**
   * 购买商品。
   *
   * 参数约束（协议层第一道防线）：
   * - customerName：1 ~ 50 个字符
   * - items：1 ~ 20 条，productId / quantity 均为正整数
   */
  server.tool(
    'purchase',
    '购买商品',
    {
      items: z
        .array(
          z.object({
            productId: z.number().int().positive().describe('商品ID'),
            quantity: z.number().int().positive().describe('购买数量'),
          }),
        )
        .min(1)
        .max(MAX_ORDER_ITEMS)
        .describe('要购买的商品列表'),
      customerName: z
        .string()
        .min(1)
        .max(MAX_CUSTOMER_NAME_LENGTH)
        .describe('客户姓名'),
    },
    async ({ items, customerName }) => {
      try {
        const order = await service.createPurchase(customerName, items);
        return toTextResult(order);
      } catch (error) {
        // 业务异常以结构化错误返回，避免 MCP 客户端收到裸异常堆栈
        const message = error instanceof Error ? error.message : String(error);
        return toTextResult({ error: message }, true);
      }
    },
  );

  return server;
}

/**
 * 默认 MCP 服务实例（兼容旧代码 `import { server }` 的用法）。
 *
 * 注意：SSE 服务端已改为每个连接调用 createMcpServer()，
 * 该单例仅供脚本 / 单连接场景使用。
 */
export const server = createMcpServer();
