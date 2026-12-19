# mcp-shopping-assistant-server

智能商城 **MCP SSE 服务端**：暴露商品、库存、订单与购买工具，供 MCP 客户端（如本仓库的 DeepSeek 客户端）调用。

完整说明（安装、配置、测试、质量门禁）见仓库根目录 [README](../README.md)。

## 功能

- SSE 传输（`GET /sse` + `POST /messages`），支持多客户端并发；
- 每个 SSE 连接创建独立 `McpServer` 实例，共享同一份领域数据（修复多连接消息串台）；
- 工具：`getProducts` / `getInventory` / `getOrders` / `purchase`；
- 健康检查 `GET /health`（含活跃连接数）；
- SSE 心跳、优雅关闭、请求体大小限制、CORS 白名单。

## 目录

```
src/
├── app.ts                  # createApp（可注入）/ startServer（监听 + 信号处理）
├── config.ts               # 环境变量解析与校验
├── logger.ts               # 分级日志
├── mcp-server-tools.ts     # createMcpServer：工具注册与参数 Schema
├── services/inventory-service.ts  # ShoppingService：商品/库存/订单 + 校验
├── types/index.ts          # 领域类型
└── index.ts                # 进程入口
```

## 配置

```bash
cp .env.example .env
```

```dotenv
PORT=8083
ALLOWED_ORIGINS=http://localhost:3000
LOG_LEVEL=info
HEARTBEAT_INTERVAL=30000
MAX_MESSAGE_BYTES=1048576
```

## 运行

```bash
npm install
npm run dev     # 开发模式（tsx watch）
npm run build   # 编译到 dist/
npm start       # 生产运行
```

健康检查：

```bash
curl http://localhost:8083/health
```

## MCP 工具

| 工具 | 参数 | 说明 |
| --- | --- | --- |
| `getProducts` | 无 | 全部商品 |
| `getInventory` | 无 | 库存 + 商品详情 |
| `getOrders` | 无 | 订单（时间倒序） |
| `purchase` | `customerName`、`items[{productId, quantity}]` | 校验库存 → 扣减 → 生成订单 |

约束：`customerName` 1~50 字符；`items` 1~20 条；`productId` / `quantity` 必须为正整数；同一商品先聚合再校验（防超卖）。

## 测试

测试位于仓库根目录：

```bash
cd ..
npm run test:unit          # 领域服务 / 配置 / 日志
npm run test:integration   # MCP 工具接口 + 真实 SSE 会话
npm run test:security      # 超卖、负数购买、协议层校验
```

## 关键修复

1. `index.ts` 修复对不存在模块的引用，构建与启动可用；
2. 每个 SSE 连接独立 `McpServer`，修复多客户端消息串台；
3. 下单改为"先聚合校验、后统一扣减"，修复超卖与部分扣减；
4. 拒绝负数/小数/字符串数量，修复"负数购买增加库存"；
5. 查询接口返回深拷贝，防止外部篡改内部数据；
6. 订单号改为独立自增序列，`reset()` 恢复构造时种子数据；
7. 加载 `.env` 并校验端口/CORS 等配置，非法值安全回退。
