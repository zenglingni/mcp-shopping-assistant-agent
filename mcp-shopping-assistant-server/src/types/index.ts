/**
 * 智能商城 MCP 服务端的领域类型定义。
 *
 * 说明：
 * 1. 这里只放"纯类型"，不包含运行时代码，便于测试用例直接复用。
 * 2. 所有对外（MCP Tool / HTTP 接口）暴露的数据结构都应在此处集中定义，
 *    避免出现多份结构不一致的隐式约定。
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
  /** 冗余的商品详情（查询库存时一并返回，方便前端展示） */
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
  /** 下单时间（ISO 8601 字符串） */
  orderDate: string;
}

/**
 * 业务错误码。
 *
 * 测试用例与上层调用方依赖错误码做断言/分支处理，
 * 因此不直接依赖错误文案（文案可变，错误码稳定）。
 */
export type ShoppingErrorCode =
  | 'INVALID_REQUEST'
  | 'PRODUCT_NOT_FOUND'
  | 'INSUFFICIENT_STOCK';
