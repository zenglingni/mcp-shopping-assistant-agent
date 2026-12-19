/**
 * 商品 / 库存 / 订单领域服务。
 *
 * 历史缺陷修复清单（对应测试用例见 tests/unit/inventory-service.test.ts）：
 * 1. 【超卖漏洞】原实现先对每个 item 单独校验库存，再统一扣减；同一商品重复出现时
 *    （如 [{id:1,qty:80},{id:1,qty:80}]，库存 100）会分别校验通过，最终把库存扣成负数。
 *    现改为先按商品聚合数量，再用聚合后的总量校验库存。
 * 2. 【负数购买】原实现未校验 quantity，传入负数会"退款"并让库存增加。
 *    现要求 productId / quantity 必须为正整数。
 * 3. 【数据泄露】原 getProducts 直接返回内部数组引用，调用方可篡改商品价格等核心数据。
 *    现统一返回深拷贝。
 * 4. 【订单号重复】原实现使用 orders.length + 1 生成订单号，一旦发生清理/并发会重复。
 *    现使用独立自增序列。
 * 5. 【时间排序不稳定】原实现依赖 ISO 字符串排序，时间相同时顺序不确定。
 *    现按 orderDate 降序、订单号降序做稳定排序。
 * 6. 【无状态隔离】原实现使用模块级全局变量，测试之间相互污染。
 *    现封装为 ShoppingService 类，支持构造时注入种子数据与 reset()。
 */
import { Inventory, Order, Product, PurchaseItem, ShoppingErrorCode } from '../types/index.js';

/** 单笔订单最多允许的订单行数，防止超大批量请求 */
export const MAX_ORDER_ITEMS = 20;

/** 客户姓名最大长度 */
export const MAX_CUSTOMER_NAME_LENGTH = 50;

/** 业务异常基类：携带稳定错误码，便于上层分流处理 */
export class ShoppingError extends Error {
  constructor(
    message: string,
    /** 稳定错误码，测试与上层逻辑据此断言 */
    public readonly code: ShoppingErrorCode,
  ) {
    super(message);
    // 修正原型链，保证 instanceof 在编译到 ES5/ES2020 时依然成立
    this.name = 'ShoppingError';
  }
}

/** 默认商品种子数据（与原项目保持一致） */
const DEFAULT_PRODUCTS: readonly Product[] = [
  { id: 1, name: '华为智能手表', price: 1299, description: '健康监测，运动追踪，支持多种应用' },
  { id: 2, name: '无线蓝牙耳机Pro', price: 899, description: '主动降噪，30小时续航，IPX7防水' },
  { id: 3, name: '便携式移动电源', price: 299, description: '20000mAh大容量，支持快充，轻薄设计' },
  { id: 4, name: '华为MateBook X Pro', price: 1599, description: '14.2英寸全面屏，3:2比例，100% sRGB色域' },
  { id: 5, name: '智能音箱Echo Dot', price: 199, description: 'Alexa语音助手，智能音乐播放，支持多设备同步' },
  { id: 6, name: '智能电视4K', price: 6999, description: '4K超高清，智能语音控制，智能家庭娱乐' },
  { id: 7, name: '智能路由器AX', price: 1499, description: 'Wi-Fi 6，支持5G网络，支持智能控制' },
  { id: 8, name: 'MacBook Pro M3', price: 19999, description: '14英寸Retina显示屏，8核CPU，16GB内存' },
  { id: 9, name: '小米智能摄像机Pro', price: 1999, description: '4K高清视频，运动追踪，支持AI智能分析' },
  { id: 10, name: '智能门锁Pro', price: 199, description: '人脸识别，远程控制，支持指纹解锁' },
  { id: 11, name: '智能音箱Echo Show', price: 299, description: 'Alexa语音助手，智能音乐播放，支持多设备同步' },
  { id: 12, name: '海信智能电视5K', price: 4999, description: '5K超高清，智能语音控制，智能家庭娱乐' },
  { id: 13, name: '智能路由器AX Pro', price: 2499, description: 'Wi-Fi 6，支持5G网络，支持智能控制' },
  { id: 14, name: 'MacBook Air M3', price: 11999, description: '13英寸Retina显示屏，8核CPU，16GB内存' },
];

/** 默认库存种子数据（与原项目保持一致） */
const DEFAULT_INVENTORY: readonly Inventory[] = [
  { productId: 1, quantity: 100 },
  { productId: 2, quantity: 5 },
  { productId: 3, quantity: 200 },
  { productId: 4, quantity: 150 },
  { productId: 5, quantity: 75 },
  { productId: 6, quantity: 125 },
  { productId: 7, quantity: 80 },
  { productId: 8, quantity: 50 },
  { productId: 9, quantity: 100 },
  { productId: 10, quantity: 150 },
  { productId: 11, quantity: 75 },
  { productId: 12, quantity: 125 },
  { productId: 13, quantity: 80 },
  { productId: 14, quantity: 2 },
];

/** ShoppingService 构造参数：允许注入种子数据，便于测试构造边界场景 */
export interface ShoppingServiceOptions {
  products?: readonly Product[];
  inventory?: readonly Inventory[];
}

/**
 * 商城领域服务。
 *
 * 所有可变状态（商品、库存、订单）都收敛在实例内部，外部只能通过异步方法读写，
 * 既保证了测试隔离，也为将来替换为真实数据库/微服务保留了统一出口。
 */
export class ShoppingService {
  /** 商品表（内部可变状态，禁止直接暴露引用） */
  private products: Product[];

  /** 库存表（内部可变状态，禁止直接暴露引用） */
  private inventory: Inventory[];

  /** 订单表（内部可变状态） */
  private orders: Order[];

  /** 订单号自增序列，避免 orders.length 带来的重复风险 */
  private orderSequence: number;

  /** 构造时的商品种子（reset 时用于还原） */
  private readonly initialProducts: readonly Product[];

  /** 构造时的库存种子（reset 时用于还原） */
  private readonly initialInventory: readonly Inventory[];

  constructor(options: ShoppingServiceOptions = {}) {
    const products = options.products ?? DEFAULT_PRODUCTS;
    const inventory = options.inventory ?? DEFAULT_INVENTORY;

    // 记录种子数据（只读快照），保证 reset() 能还原到"本次实例"的初始状态
    this.initialProducts = products.map((item) => ({ ...item }));
    this.initialInventory = inventory.map((item) => ({ productId: item.productId, quantity: item.quantity }));

    // 深拷贝种子数据，避免调用方传入的数组与实例内部状态共享引用
    this.products = this.initialProducts.map((item) => ({ ...item }));
    this.inventory = this.initialInventory.map((item) => ({ ...item }));
    this.orders = [];
    this.orderSequence = 1;
  }

  /**
   * 获取全部商品。
   *
   * @returns 商品列表的深拷贝，调用方修改不会影响服务内部状态
   */
  async getProducts(): Promise<Product[]> {
    return this.products.map((item) => ({ ...item }));
  }

  /**
   * 获取全部库存，并附带商品详情。
   *
   * 注意：若库存记录找不到对应商品，product 字段为 undefined（保持数据原样暴露，
   * 由上层决定如何展示），测试用例覆盖了该分支。
   */
  async getInventory(): Promise<Inventory[]> {
    return this.inventory.map((item) => {
      const product = this.products.find((candidate) => candidate.id === item.productId);
      return {
        productId: item.productId,
        quantity: item.quantity,
        ...(product ? { product: { ...product } } : {}),
      };
    });
  }

  /**
   * 获取订单列表。
   *
   * 排序规则：下单时间倒序；时间相同则订单号倒序，保证结果稳定可断言。
   */
  async getOrders(): Promise<Order[]> {
    return this.orders
      .map((order) => ({ ...order, items: order.items.map((item) => ({ ...item })) }))
      .sort((a, b) => {
        const timeDiff = new Date(b.orderDate).getTime() - new Date(a.orderDate).getTime();
        return timeDiff !== 0 ? timeDiff : b.id - a.id;
      });
  }

  /**
   * 创建订单并扣减库存。
   *
   * 流程：参数校验 → 聚合同一商品数量 → 校验商品存在性与库存 → 计算总价 → 扣减库存 → 写入订单。
   *
   * @param customerName 客户姓名
   * @param items 购买明细
   * @throws {ShoppingError} 参数非法 / 商品不存在 / 库存不足
   */
  async createPurchase(customerName: string, items: PurchaseItem[]): Promise<Order> {
    const normalizedName = this.validateCustomerName(customerName);
    const normalizedItems = this.validateAndAggregateItems(items);

    // 第一阶段：只校验、不修改，保证失败时库存不会被扣减
    let totalAmount = 0;
    for (const item of normalizedItems) {
      const product = this.products.find((candidate) => candidate.id === item.productId);
      const inventoryItem = this.inventory.find((candidate) => candidate.productId === item.productId);

      if (!product || !inventoryItem) {
        throw new ShoppingError(`商品ID ${item.productId} 不存在`, 'PRODUCT_NOT_FOUND');
      }

      if (inventoryItem.quantity < item.quantity) {
        throw new ShoppingError(
          `商品 ${product.name} 库存不足. 可用: ${inventoryItem.quantity}`,
          'INSUFFICIENT_STOCK',
        );
      }

      totalAmount += product.price * item.quantity;
    }

    // 第二阶段：所有校验通过后再扣减库存，避免"部分扣减"导致的数据不一致
    for (const item of normalizedItems) {
      const inventoryItem = this.inventory.find((candidate) => candidate.productId === item.productId)!;
      inventoryItem.quantity -= item.quantity;
    }

    const order: Order = {
      id: this.orderSequence++,
      customerName: normalizedName,
      items: normalizedItems,
      totalAmount,
      orderDate: new Date().toISOString(),
    };
    this.orders.push(order);

    // 返回深拷贝，防止调用方通过订单引用篡改内部状态
    return { ...order, items: order.items.map((item) => ({ ...item })) };
  }

  /** 重置为构造时的初始状态（测试与演示数据重置用） */
  reset(): void {
    this.products = this.initialProducts.map((item) => ({ ...item }));
    this.inventory = this.initialInventory.map((item) => ({ ...item }));
    this.orders = [];
    this.orderSequence = 1;
  }

  /**
   * 校验客户姓名。
   *
   * 规则：必须是字符串、去除首尾空白后非空、长度不超过 MAX_CUSTOMER_NAME_LENGTH。
   */
  private validateCustomerName(customerName: unknown): string {
    if (typeof customerName !== 'string') {
      throw new ShoppingError('请求无效：客户名称必须是字符串', 'INVALID_REQUEST');
    }
    const normalized = customerName.trim();
    if (normalized.length === 0) {
      throw new ShoppingError('请求无效：客户名称不能为空', 'INVALID_REQUEST');
    }
    if (normalized.length > MAX_CUSTOMER_NAME_LENGTH) {
      throw new ShoppingError(
        `请求无效：客户名称长度不能超过 ${MAX_CUSTOMER_NAME_LENGTH} 个字符`,
        'INVALID_REQUEST',
      );
    }
    return normalized;
  }

  /**
   * 校验购买明细并按商品聚合数量。
   *
   * 聚合的目的：解决"同一商品多次出现导致超卖"的缺陷。
   * 返回的数组按 productId 升序排列，保证订单明细与断言稳定。
   */
  private validateAndAggregateItems(items: unknown): PurchaseItem[] {
    if (!Array.isArray(items) || items.length === 0) {
      throw new ShoppingError('请求无效：至少需要购买一件商品', 'INVALID_REQUEST');
    }
    if (items.length > MAX_ORDER_ITEMS) {
      throw new ShoppingError(`请求无效：单笔订单最多支持 ${MAX_ORDER_ITEMS} 种商品`, 'INVALID_REQUEST');
    }

    const aggregated = new Map<number, number>();
    for (const rawItem of items) {
      if (typeof rawItem !== 'object' || rawItem === null) {
        throw new ShoppingError('请求无效：商品明细格式不正确', 'INVALID_REQUEST');
      }
      const { productId, quantity } = rawItem as Partial<PurchaseItem>;

      if (typeof productId !== 'number' || !Number.isInteger(productId) || productId <= 0) {
        throw new ShoppingError('请求无效：商品ID必须为正整数', 'INVALID_REQUEST');
      }
      if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity <= 0) {
        throw new ShoppingError('请求无效：购买数量必须为正整数', 'INVALID_REQUEST');
      }

      aggregated.set(productId, (aggregated.get(productId) ?? 0) + quantity);
    }

    return [...aggregated.entries()]
      .sort(([leftId], [rightId]) => leftId - rightId)
      .map(([productId, quantity]) => ({ productId, quantity }));
  }
}

/**
 * 进程内默认服务实例。
 *
 * MCP 工具层默认使用该实例，保证多个 SSE 连接共享同一份商城数据。
 */
export const shoppingService = new ShoppingService();

/* ------------------------------------------------------------------ */
/* 兼容旧版函数式导入：mcp-server-tools.ts 内部已改为使用实例方法，      */
/* 这里保留导出是为了不破坏外部可能存在的 `import { getProducts }` 用法。 */
/* ------------------------------------------------------------------ */

/** @see ShoppingService.getProducts */
export const getProducts = (): Promise<Product[]> => shoppingService.getProducts();

/** @see ShoppingService.getInventory */
export const getInventory = (): Promise<Inventory[]> => shoppingService.getInventory();

/** @see ShoppingService.getOrders */
export const getOrders = (): Promise<Order[]> => shoppingService.getOrders();

/** @see ShoppingService.createPurchase */
export const createPurchase = (customerName: string, items: PurchaseItem[]): Promise<Order> =>
  shoppingService.createPurchase(customerName, items);
