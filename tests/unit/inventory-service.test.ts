/**
 * 单元测试：商城领域服务（商品 / 库存 / 订单）。
 *
 * 覆盖重点（对应代码注释中的历史缺陷修复）：
 * - 正向：查询、下单、库存扣减、订单号自增；
 * - 边界：重复商品聚合、刚好等于库存、单笔 20 条明细、客户名 50 字符；
 * - 异常：空明细、超量明细、非整数/负数/零、未知商品、库存不足、非法客户名；
 * - 安全性：返回值深拷贝、失败不产生副作用、库存不会被扣成负数。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_CUSTOMER_NAME_LENGTH,
  MAX_ORDER_ITEMS,
  ShoppingError,
  ShoppingService,
} from '../../mcp-shopping-assistant-server/src/services/inventory-service.js';
import type { Inventory, Product } from '../../mcp-shopping-assistant-server/src/types/index.js';

/** 测试用小型种子数据，便于精确断言 */
const PRODUCTS: Product[] = [
  { id: 1, name: '商品A', price: 100, description: 'A' },
  { id: 2, name: '商品B', price: 50, description: 'B' },
];

const INVENTORY: Inventory[] = [
  { productId: 1, quantity: 10 },
  { productId: 2, quantity: 3 },
];

describe('ShoppingService - 查询', () => {
  let service: ShoppingService;

  beforeEach(() => {
    service = new ShoppingService({ products: PRODUCTS, inventory: INVENTORY });
  });

  it('getProducts 应返回全部商品', async () => {
    await expect(service.getProducts()).resolves.toEqual(PRODUCTS);
  });

  it('getProducts 返回深拷贝：外部修改不应影响内部数据', async () => {
    const products = await service.getProducts();
    products[0].price = 0.01;
    products.push({ id: 99, name: '注入商品', price: 0, description: '' });

    const fresh = await service.getProducts();
    expect(fresh).toHaveLength(2);
    expect(fresh[0].price).toBe(100);
  });

  it('getInventory 应附带商品详情', async () => {
    const inventory = await service.getInventory();
    expect(inventory[0]).toEqual({ productId: 1, quantity: 10, product: PRODUCTS[0] });
  });

  it('库存记录找不到商品时 product 应为 undefined（不抛异常）', async () => {
    const serviceWithOrphan = new ShoppingService({
      products: PRODUCTS,
      inventory: [{ productId: 999, quantity: 5 }],
    });

    const [item] = await serviceWithOrphan.getInventory();
    expect(item.productId).toBe(999);
    expect(item.product).toBeUndefined();
  });

  it('getOrders 初始为空数组', async () => {
    await expect(service.getOrders()).resolves.toEqual([]);
  });
});

describe('ShoppingService - 下单正向流程', () => {
  let service: ShoppingService;

  beforeEach(() => {
    service = new ShoppingService({ products: PRODUCTS, inventory: INVENTORY });
  });

  it('应正确计算总价、扣减库存并生成订单', async () => {
    const order = await service.createPurchase('张三', [
      { productId: 1, quantity: 2 },
      { productId: 2, quantity: 1 },
    ]);

    expect(order.id).toBe(1);
    expect(order.customerName).toBe('张三');
    expect(order.totalAmount).toBe(2 * 100 + 1 * 50);
    expect(order.items).toEqual([
      { productId: 1, quantity: 2 },
      { productId: 2, quantity: 1 },
    ]);
    expect(Number.isNaN(Date.parse(order.orderDate))).toBe(false);

    const inventory = await service.getInventory();
    expect(inventory.find((item) => item.productId === 1)?.quantity).toBe(8);
    expect(inventory.find((item) => item.productId === 2)?.quantity).toBe(2);

    await expect(service.getOrders()).resolves.toEqual([order]);
  });

  it('客户名应去除首尾空白', async () => {
    const order = await service.createPurchase('  李四  ', [{ productId: 1, quantity: 1 }]);
    expect(order.customerName).toBe('李四');
  });

  it('重复商品应聚合成一条明细（防止超卖）', async () => {
    const order = await service.createPurchase('王五', [
      { productId: 1, quantity: 2 },
      { productId: 1, quantity: 3 },
    ]);

    expect(order.items).toEqual([{ productId: 1, quantity: 5 }]);
    expect(order.totalAmount).toBe(500);

    const inventory = await service.getInventory();
    expect(inventory[0].quantity).toBe(5);
  });

  it('购买数量刚好等于库存应成功，库存归零', async () => {
    const order = await service.createPurchase('赵六', [{ productId: 2, quantity: 3 }]);
    expect(order.totalAmount).toBe(150);

    const inventory = await service.getInventory();
    expect(inventory.find((item) => item.productId === 2)?.quantity).toBe(0);
  });

  it('订单号应严格自增，不因查询次数变化', async () => {
    await service.getOrders();
    const first = await service.createPurchase('A', [{ productId: 1, quantity: 1 }]);
    await service.getOrders();
    const second = await service.createPurchase('B', [{ productId: 1, quantity: 1 }]);

    expect(first.id).toBe(1);
    expect(second.id).toBe(2);
  });

  it('订单列表应按时间倒序返回（同一时间按订单号倒序）', async () => {
    const first = await service.createPurchase('A', [{ productId: 1, quantity: 1 }]);
    const second = await service.createPurchase('B', [{ productId: 1, quantity: 1 }]);

    const orders = await service.getOrders();
    expect(orders[0].id).toBe(second.id);
    expect(orders[1].id).toBe(first.id);
  });

  it('返回的订单应为深拷贝', async () => {
    const order = await service.createPurchase('A', [{ productId: 1, quantity: 1 }]);
    order.totalAmount = -1;
    order.items[0].quantity = 999;

    const [stored] = await service.getOrders();
    expect(stored.totalAmount).toBe(100);
    expect(stored.items[0].quantity).toBe(1);
  });

  it('单笔最多允许 20 条明细（边界值应通过）', async () => {
    // 构造 20 种商品、每种库存 1 件，验证边界值恰好可以通过
    const wideProducts: Product[] = Array.from({ length: MAX_ORDER_ITEMS }, (_, index) => ({
      id: index + 1,
      name: `商品${index + 1}`,
      price: 1,
      description: '',
    }));
    const wideInventory: Inventory[] = wideProducts.map((product) => ({
      productId: product.id,
      quantity: 1,
    }));
    const wideService = new ShoppingService({ products: wideProducts, inventory: wideInventory });

    const order = await wideService.createPurchase(
      '批量客户',
      wideProducts.map((product) => ({ productId: product.id, quantity: 1 })),
    );
    expect(order.items).toHaveLength(MAX_ORDER_ITEMS);
    expect(order.totalAmount).toBe(MAX_ORDER_ITEMS);
  });

  it('客户名长度为 50 时应通过（边界值）', async () => {
    const name = '客'.repeat(MAX_CUSTOMER_NAME_LENGTH);
    const order = await service.createPurchase(name, [{ productId: 1, quantity: 1 }]);
    expect(order.customerName).toHaveLength(MAX_CUSTOMER_NAME_LENGTH);
  });
});

describe('ShoppingService - 下单异常与安全边界', () => {
  let service: ShoppingService;

  beforeEach(() => {
    service = new ShoppingService({ products: PRODUCTS, inventory: INVENTORY });
  });

  /** 断言抛出指定错误码的 ShoppingError */
  const expectShoppingError = async (promise: Promise<unknown>, code: string): Promise<void> => {
    await expect(promise).rejects.toMatchObject({ name: 'ShoppingError', code });
  };

  it('业务异常应为 ShoppingError 实例（可被上层按类型捕获）', async () => {
    await expect(service.createPurchase('', [])).rejects.toBeInstanceOf(ShoppingError);
  });

  it('客户名为空/空白应拒绝', async () => {
    await expectShoppingError(service.createPurchase('', [{ productId: 1, quantity: 1 }]), 'INVALID_REQUEST');
    await expectShoppingError(service.createPurchase('   ', [{ productId: 1, quantity: 1 }]), 'INVALID_REQUEST');
  });

  it('客户名超长应拒绝', async () => {
    await expectShoppingError(
      service.createPurchase('客'.repeat(MAX_CUSTOMER_NAME_LENGTH + 1), [{ productId: 1, quantity: 1 }]),
      'INVALID_REQUEST',
    );
  });

  it('客户名非字符串应拒绝', async () => {
    await expectShoppingError(
      service.createPurchase(123 as unknown as string, [{ productId: 1, quantity: 1 }]),
      'INVALID_REQUEST',
    );
  });

  it('空明细 / 非数组应拒绝', async () => {
    await expectShoppingError(service.createPurchase('A', []), 'INVALID_REQUEST');
    await expectShoppingError(
      service.createPurchase('A', 'not-array' as unknown as []),
      'INVALID_REQUEST',
    );
  });

  it('明细超过 20 条应拒绝', async () => {
    const items = Array.from({ length: MAX_ORDER_ITEMS + 1 }, () => ({ productId: 1, quantity: 1 }));
    await expectShoppingError(service.createPurchase('A', items), 'INVALID_REQUEST');
  });

  it('明细项为 null / 非对象应拒绝', async () => {
    await expectShoppingError(
      service.createPurchase('A', [null as unknown as { productId: number; quantity: number }]),
      'INVALID_REQUEST',
    );
  });

  it.each([
    ['商品ID为 0', { productId: 0, quantity: 1 }],
    ['商品ID为负数', { productId: -1, quantity: 1 }],
    ['商品ID为小数', { productId: 1.5, quantity: 1 }],
    ['商品ID为字符串', { productId: '1' as unknown as number, quantity: 1 }],
    ['数量为 0', { productId: 1, quantity: 0 }],
    ['数量为负数', { productId: 1, quantity: -5 }],
    ['数量为小数', { productId: 1, quantity: 1.5 }],
    ['数量为字符串', { productId: 1, quantity: '2' as unknown as number }],
  ])('%s 应拒绝', async (_case, item) => {
    await expectShoppingError(service.createPurchase('A', [item]), 'INVALID_REQUEST');
  });

  it('未知商品应返回 PRODUCT_NOT_FOUND', async () => {
    await expectShoppingError(service.createPurchase('A', [{ productId: 999, quantity: 1 }]), 'PRODUCT_NOT_FOUND');
  });

  it('库存不足应返回 INSUFFICIENT_STOCK 且不扣减任何库存', async () => {
    await expectShoppingError(service.createPurchase('A', [{ productId: 2, quantity: 4 }]), 'INSUFFICIENT_STOCK');

    const inventory = await service.getInventory();
    expect(inventory.find((item) => item.productId === 2)?.quantity).toBe(3);
  });

  it('重复商品聚合后超过库存应拒绝（超卖回归用例）', async () => {
    // 库存 3，分两次各买 2 件，聚合后 4 件超卖
    await expectShoppingError(
      service.createPurchase('A', [
        { productId: 2, quantity: 2 },
        { productId: 2, quantity: 2 },
      ]),
      'INSUFFICIENT_STOCK',
    );

    const inventory = await service.getInventory();
    expect(inventory.find((item) => item.productId === 2)?.quantity).toBe(3);
    await expect(service.getOrders()).resolves.toEqual([]);
  });

  it('部分商品库存不足时，其他商品库存也不能被扣减（事务性）', async () => {
    await expectShoppingError(
      service.createPurchase('A', [
        { productId: 1, quantity: 1 },
        { productId: 2, quantity: 100 },
      ]),
      'INSUFFICIENT_STOCK',
    );

    const inventory = await service.getInventory();
    expect(inventory.find((item) => item.productId === 1)?.quantity).toBe(10);
    expect(inventory.find((item) => item.productId === 2)?.quantity).toBe(3);
  });

  it('失败后库存不会变成负数', async () => {
    await service.createPurchase('A', [{ productId: 2, quantity: 3 }]).catch(() => undefined);
    await service.createPurchase('B', [{ productId: 2, quantity: 1 }]).catch(() => undefined);

    const inventory = await service.getInventory();
    expect(inventory.find((item) => item.productId === 2)!.quantity).toBeGreaterThanOrEqual(0);
  });
});

describe('ShoppingService - reset', () => {
  it('reset 应恢复种子数据并清空订单', async () => {
    const service = new ShoppingService({ products: PRODUCTS, inventory: INVENTORY });
    await service.createPurchase('A', [{ productId: 1, quantity: 1 }]);

    service.reset();

    await expect(service.getOrders()).resolves.toEqual([]);
    const inventory = await service.getInventory();
    // reset 恢复到"本实例构造时"注入的种子数据
    expect(inventory.find((item) => item.productId === 1)?.quantity).toBe(10);
    // 订单号也重置
    const order = await service.createPurchase('B', [{ productId: 1, quantity: 1 }]);
    expect(order.id).toBe(1);
  });
});
