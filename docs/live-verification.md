# 真实 DeepSeek 链路验证记录

> 执行时间：2026-12-20
> 执行环境：Node.js v22.23.2 / macOS
> 模型配置：`DEEPSEEK_MODEL=deepseek-chat`，`DEEPSEEK_BASE_URL=https://api.deepseek.com`
> 说明：本记录为**真实接口调用**结果，与 `docs/test-report.md` 中的离线自动化测试互为补充。

## 1. 连通性冒烟（`npm run smoke:live`）

| 项目 | 结果 |
| --- | --- |
| HTTP 状态 | 200 |
| 耗时 | 521ms |
| 请求模型 | `deepseek-chat` |
| 响应 `model` 字段 | `deepseek-flash`（DeepSeek 服务端路由别名，非配置错误） |
| 回复内容 | 可用 |
| Token 用量 | prompt 9 / completion 1 / total 10 |

结论：API Key 有效、额度正常、`deepseek-chat` 可调用。

## 2. 全链路下单（`POST /api/chat`）

请求：

```json
{"message":"帮我下单：买 1 个商品 3，客户叫张三，下单后告诉我订单号和金额","history":[]}
```

| 项目 | 结果 |
| --- | --- |
| HTTP 状态 | 200 |
| 端到端耗时 | 1.447s |
| 工具调用序列 | `getProducts` → `getInventory` → `purchase` |
| 回复摘要 | 订单号 1、客户张三、便携式移动电源 ×1、金额 299.00 元 |
| 订单落库 | `[{id:1, customerName:"张三", items:[{productId:3,quantity:1}], totalAmount:299}]` |
| 库存变化 | 商品 3：200 → 199 |

结论：真实模型完成了**多轮工具调用**（本项目的关键修复点），订单与库存数据一致。

## 3. 异常场景（`POST /api/chat`）

请求：

```json
{"message":"帮我买 999 个商品 2，客户李四","history":[]}
```

| 项目 | 结果 |
| --- | --- |
| HTTP 状态 | 200 |
| 耗时 | 1.215s |
| 工具调用 | `getProducts`、`getInventory`（模型识别库存仅 5 件后主动拒绝下单，未调用 `purchase`） |
| 回复摘要 | 明确说明库存不足（需 999、可用 5），给出"调整为 5 个以内"等建议 |
| 副作用 | 无：订单总数仍为 1，商品 2 库存仍为 5 |

结论：库存不足场景下模型行为正确，业务数据零副作用。

## 4. 流式接口（`POST /api/chat_sse`）

请求：

```json
{"message":"商品1多少钱？","history":[]}
```

| 项目 | 结果 |
| --- | --- |
| 事件类型 | `stream_start`、`thinking_update`、`tool_call_request`、`tool_call_result`、`text_delta`、`stream_end` |
| 事件顺序 | 以 `stream_start` 开始、`stream_end` 结束，符合前端契约 |
| 聚合文本 | 商品 1 为「华为智能手表」，价格 1299.00 元…… |
| 事实准确性 | 价格与种子数据一致，未编造 |

结论：NDJSON 流式链路、工具事件回传与最终文案均正常。

## 5. 结论

1. DeepSeek `deepseek-chat` 替换生效，真实请求可用；
2. 多轮工具调用、订单落库、库存扣减、流式事件在真实模型下均正确；
3. 异常输入不会产生副作用；
4. 服务端与客户端的优雅关闭（SIGTERM）正常工作。

## 6. 复现方式

```bash
# 1. 连通性
npm run smoke:live

# 2. 全链路（两个终端）
npm run dev:server
npm run dev:client
# 浏览器打开 http://localhost:3000，或使用 curl 调用 /api/chat、/api/chat_sse
```
