/**
 * MCP 工具注册模块（Streamable HTTP 版）。
 *
 * 关键设计：
 * 1. createMcpServer() 工厂：每个 MCP 会话创建独立 McpServer 实例，
 *    但共享同一个 ShoppingService，既保证多客户端会话隔离，又保证业务数据一致。
 *    （历史缺陷：复用模块级单例会让多客户端消息串台）
 * 2. 参数校验前置到协议层：purchase 的 productId / quantity 使用 zod 限定为正整数，
 *    非法参数在进入业务层之前就被拒绝，避免"负数购买导致库存增加"。
 * 3. 业务异常统一以 isError: true 返回，客户端可稳定识别失败语义，
 *    同时不会把裸异常堆栈暴露给模型或最终用户。
 *
 * 注意事项：
 * - 工具实现里只做"调用 service + 序列化结果"，不要在此维护任何状态，
 *   否则会破坏"会话隔离但数据共享"的前提；
 * - 新增工具时必须保持一致的返回结构（toTextResult），否则客户端解析会分叉。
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
 *
 * @param payload 业务返回值
 * @param isError 是否标记为业务错误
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
 * 每次调用都会返回一个全新的 McpServer（工具定义随之重新注册），
 * 这样每个 MCP 会话拥有独立实例、不会互相串台；而 service 是共享的，
 * 所以不同会话看到的商品、库存、订单是同一份数据。
 *
 * 工具清单：getProducts / getInventory / getOrders / purchase。
 * 除 purchase 外均为只读查询，因此不需要错误包装（服务层不会抛业务异常）。
 *
 * @param service 领域服务实例，默认使用进程内单例（多个会话共享数据）
 * @param serverInfo 服务元信息，默认 1.0.0 版本
 * @returns 已完成工具注册、尚未 connect 的 MCP 服务实例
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
  server.registerTool('getProducts', { description: '获取所有产品信息' }, async () => {
    const products = await service.getProducts();
    return toTextResult(products);
  });

  /** 获取所有产品的库存信息（含商品详情） */
  server.registerTool('getInventory', { description: '获取所有产品的库存信息' }, async () => {
    const inventory = await service.getInventory();
    return toTextResult(inventory);
  });

  /** 获取所有订单信息（按下单时间倒序） */
  server.registerTool('getOrders', { description: '获取所有订单信息' }, async () => {
    const orders = await service.getOrders();
    return toTextResult(orders);
  });

  /**
   * 购买商品。
   *
   * 参数约束（协议层第一道防线）：
   * - customerName：1 ~ 50 个字符
   * - items：1 ~ 20 条，productId / quantity 均为正整数
   *
   * 这里的约束与业务层校验是"双层防护"：协议层拦截能给出清晰的参数错误，
   * 业务层校验则保证即使绕过协议（直连服务）也不会产生脏数据。
   * `.describe()` 的文案会进入 tools/list 结果，供模型理解字段含义，因此必须写清中文语义。
   */
  server.registerTool(
    'purchase',
    {
      description: '购买商品',
      inputSchema: {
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
 * 注意：HTTP 服务端已改为每个会话调用 createMcpServer()，
 * 该单例仅供脚本 / 单连接（InMemoryTransport）场景使用。
 */
export const server = createMcpServer();
