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

/**
 * 客户姓名最大长度。
 *
 * 与 mcp-server-tools.ts 中 zod schema 的 `.max()` 使用同一个常量，
 * 保证"协议层校验"与"业务层校验"口径一致，不会出现协议放行但业务拒绝的割裂体验。
 */
export const MAX_CUSTOMER_NAME_LENGTH = 50;

/** 业务异常基类：携带稳定错误码，便于上层分流处理 */
export class ShoppingError extends Error {
  /**
   * @param message 面向调用方的错误文案（会原样透传到 MCP 工具结果，不包含堆栈）
   * @param code 稳定错误码，用于程序分支而非文案匹配
   */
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

/**
 * 默认商品种子数据（与原项目保持一致）。
 *
 * 声明为 readonly 只是"编译期不可改"的约定，真正的隔离靠构造时的拷贝；
 * 商品 8 / 14 等高价商品主要用来观察金额计算，不做特殊处理。
 */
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

/**
 * 默认库存种子数据（与原项目保持一致）。
 *
 * 其中商品 2（5 件）与商品 14（2 件）库存偏低，是演示/测试"库存不足"分支的天然样本。
 */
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
  /** 商品种子；缺省使用 DEFAULT_PRODUCTS */
  products?: readonly Product[];
  /** 库存种子；缺省使用 DEFAULT_INVENTORY（注意：这里只取 productId 与 quantity） */
  inventory?: readonly Inventory[];
}

/**
 * 商城领域服务。
 *
 * 所有可变状态（商品、库存、订单）都收敛在实例内部，外部只能通过异步方法读写，
 * 既保证了测试隔离，也为将来替换为真实数据库/微服务保留了统一出口。
 *
 * 为什么方法都声明为 async：当前实现是纯内存操作，返回 Promise 只是为了让调用方
 * 提前按"异步 I/O"的方式编排代码，后续换数据库时无需改动任何调用点。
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
    // 库存只保留 productId / quantity：product 是查询时的冗余展示字段，
    // 若一并快照，reset 后可能出现商品信息与当前商品表不一致的错位
    this.initialInventory = inventory.map((item) => ({ productId: item.productId, quantity: item.quantity }));

    // 深拷贝种子数据，避免调用方传入的数组与实例内部状态共享引用
    this.products = this.initialProducts.map((item) => ({ ...item }));
    this.inventory = this.initialInventory.map((item) => ({ ...item }));
    this.orders = [];
    // 订单号从 1 开始，独立于 orders 数组长度（见文件头的订单号重复缺陷说明）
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
   *
   * @returns 新的数组与新的对象，商品详情同样是拷贝，调用方修改不会污染内部状态
   */
  async getInventory(): Promise<Inventory[]> {
    return this.inventory.map((item) => {
      // 商品数量很小，用线性查找最直观；换成 Map 索引属于未经验证的优化，这里不做
      const product = this.products.find((candidate) => candidate.id === item.productId);
      return {
        productId: item.productId,
        quantity: item.quantity,
        // 只有查到商品时才补 product 字段，保持"脏数据也不报错"的容错语义
        ...(product ? { product: { ...product } } : {}),
      };
    });
  }

  /**
   * 获取订单列表。
   *
   * 排序规则：下单时间倒序；时间相同则订单号倒序，保证结果稳定可断言。
   *
   * @returns 深拷贝后的订单数组；内部订单表本身不排序，避免读取操作改变内部状态
   */
  async getOrders(): Promise<Order[]> {
    // 先深拷贝再排序：直接 sort 内部数组会就地改变存储顺序，造成"读接口有副作用"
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
   * 之所以拆成"先全量校验、再统一扣减"两阶段：单阶段边校验边扣减时，
   * 只要中途某个商品库存不足，前面的商品就已经被扣掉了，会产生不一致的脏数据。
   *
   * @param customerName 客户姓名
   * @param items 购买明细
   * @returns 新创建的订单（深拷贝）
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

      // 商品表与库存表任一缺失都视为"商品不存在"，避免出现无库存记录可扣减的情况
      if (!product || !inventoryItem) {
        throw new ShoppingError(`商品ID ${item.productId} 不存在`, 'PRODUCT_NOT_FOUND');
      }

      // 此处比较的是聚合后的总量，因此同一商品重复出现也不会绕过校验（防超卖）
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
      // 上面的循环已确认该库存记录存在，故此处用非空断言而非再做一次判空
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
    // 重置时同样走拷贝而非直接赋值 initialXxx，避免内部状态与"出厂快照"共享引用
    this.products = this.initialProducts.map((item) => ({ ...item }));
    this.inventory = this.initialInventory.map((item) => ({ ...item }));
    this.orders = [];
    // 订单号序列一并复位，否则 reset 后订单号会从中间值开始，影响断言
    this.orderSequence = 1;
  }

  /**
   * 校验客户姓名。
   *
   * 规则：必须是字符串、去除首尾空白后非空、长度不超过 MAX_CUSTOMER_NAME_LENGTH。
   * 校验通过返回 trim 后的值，保证入库数据不携带无意义的首尾空格。
   *
   * @param customerName 原始入参（unknown：同样来自不可信的客户端 JSON）
   * @returns 去除首尾空白后的合法姓名
   * @throws {ShoppingError} 类型错误 / 去空白后为空 / 超长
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
   *
   * @param items 原始入参（类型为 unknown：来自 MCP 客户端的 JSON 不可信）
   * @returns 已归一化、按 productId 升序的明细数组，可直接用于库存校验与扣减
   * @throws {ShoppingError} 明细非数组/为空/超条数，或任一条目的字段非法
   */
  private validateAndAggregateItems(items: unknown): PurchaseItem[] {
    // 先做结构与规模校验，把明显非法的请求挡在逐条校验之前，减少无谓遍历
    if (!Array.isArray(items) || items.length === 0) {
      throw new ShoppingError('请求无效：至少需要购买一件商品', 'INVALID_REQUEST');
    }
    if (items.length > MAX_ORDER_ITEMS) {
      throw new ShoppingError(`请求无效：单笔订单最多支持 ${MAX_ORDER_ITEMS} 种商品`, 'INVALID_REQUEST');
    }

    // key=productId value=累计数量：用 Map 聚合，天然处理"同商品分散在多条明细"的情况
    const aggregated = new Map<number, number>();
    for (const rawItem of items) {
      // 入参来自网络，不能假定数组元素一定是对象，null 也需要单独排除
      if (typeof rawItem !== 'object' || rawItem === null) {
        throw new ShoppingError('请求无效：商品明细格式不正确', 'INVALID_REQUEST');
      }
      const { productId, quantity } = rawItem as Partial<PurchaseItem>;

      // 要求"正整数"而不只是 number：负数会变成退库存，小数会让库存出现非整数
      if (typeof productId !== 'number' || !Number.isInteger(productId) || productId <= 0) {
        throw new ShoppingError('请求无效：商品ID必须为正整数', 'INVALID_REQUEST');
      }
      if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity <= 0) {
        throw new ShoppingError('请求无效：购买数量必须为正整数', 'INVALID_REQUEST');
      }

      aggregated.set(productId, (aggregated.get(productId) ?? 0) + quantity);
    }

    // 排序后再返回，使订单明细顺序与客户端提交顺序无关，便于稳定断言与去重展示
    return [...aggregated.entries()]
      .sort(([leftId], [rightId]) => leftId - rightId)
      .map(([productId, quantity]) => ({ productId, quantity }));
  }
}

/**
 * 进程内默认服务实例。
 *
 * MCP 工具层默认使用该实例，保证多个 MCP 会话共享同一份商城数据。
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
