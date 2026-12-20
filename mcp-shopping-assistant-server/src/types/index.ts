/**
 * 智能商城 MCP 服务端的领域类型定义。
 *
 * 说明：
 * 1. 这里只放"纯类型"，不包含运行时代码，便于测试用例直接复用。
 * 2. 所有对外（MCP Tool / HTTP 接口）暴露的数据结构都应在此处集中定义，
 *    避免出现多份结构不一致的隐式约定。
 * 3. 因为只有类型没有实现，本文件在编译后不产生任何运行时开销，
 *    可以被任何层（服务层 / 工具层 / 测试）直接 import type。
 */

/** 商品信息 */
export interface Product {
  /** 商品唯一 ID（正整数） */
  id: number;
  /** 商品名称 */
  name: string;
  /** 商品单价（单位：元） */
  price: number;
  /** 商品描述 */
  description: string;
}

/** 库存信息 */
export interface Inventory {
  /** 关联的商品 ID */
  productId: number;
  /** 当前可用库存数量 */
  quantity: number;
  /**
   * 冗余的商品详情（查询库存时一并返回，方便前端展示）。
   *
   * 之所以是可选字段：库存表与商品表在数据模型上是解耦的，
   * 允许存在"有库存记录但商品已被下架"的脏数据，此时该字段为 undefined，
   * 由上层决定如何展示，而不是在这里强行补齐或抛错。
   */
  product?: Product;
}

/** 订单行：一次购买中某个商品的数量 */
export interface PurchaseItem {
  /** 商品 ID（正整数） */
  productId: number;
  /** 购买数量（正整数） */
  quantity: number;
}

/** 订单信息 */
export interface Order {
  /** 订单号，从 1 开始自增 */
  id: number;
  /** 客户姓名 */
  customerName: string;
  /** 订单明细 */
  items: PurchaseItem[];
  /** 订单总金额（单位：元） */
  totalAmount: number;
  /**
   * 下单时间（ISO 8601 字符串）。
   *
   * 存字符串而不是 Date 对象：订单要经 JSON 序列化后传给 MCP 客户端，
   * 字符串在序列化/反序列化链路上不会丢精度，也不会因时区处理产生歧义。
   */
  orderDate: string;
}

/**
 * 业务错误码。
 *
 * 测试用例与上层调用方依赖错误码做断言/分支处理，
 * 因此不直接依赖错误文案（文案可变，错误码稳定）。
 */
export type ShoppingErrorCode =
  /** 请求参数非法：非字符串姓名、空明细、非正整数 ID/数量、超出条数上限等 */
  | 'INVALID_REQUEST'
  /** 商品不存在：商品表或库存表中都查不到该 productId */
  | 'PRODUCT_NOT_FOUND'
  /** 库存不足：可用库存小于（聚合后的）购买数量 */
  | 'INSUFFICIENT_STOCK';
