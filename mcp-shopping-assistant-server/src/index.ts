/**
 * 服务端入口（生产启动路径）。
 *
 * 职责：
 * - 作为 `npm start` / `node dist/index.js` 的执行起点，只负责"拉起服务 + 兜底异常处理"，
 *   不承载任何装配逻辑（装配在 app.ts，配置解析在 config.ts）。
 *
 * 关键设计：
 * - 与 app.ts 底部的 isDirectRun 分支互补：那里服务于 `npm run dev`（tsx 直跑源码），
 *   这里服务于编译后的正式产物，两条路径复用同一个 startServer()。
 *
 * 注意事项：
 * - 不要在此文件追加业务逻辑，否则测试无法复用（import 时会立即启动进程）。
 *
 * 修复历史缺陷：原文件 `import './mcp-sse-server'` 引用了一个不存在的模块，
 * 导致 `npm run build` / `npm start` 必然失败。现直接调用 startServer()。
 */
import { startServer } from './app.js';

/**
 * 以"生产入口"的方式启动服务：直接使用 config.ts 解析出的环境变量配置。
 *
 * 启动属于异步过程（需要真正 listen 端口），失败时必须显式记录并以非 0 退出码结束进程，
 * 否则容器/进程管理器会把启动失败误判为健康状态，问题会被长期掩盖。
 */
startServer().catch((error: unknown) => {
  console.error('服务启动失败:', error);
  process.exit(1);
});
