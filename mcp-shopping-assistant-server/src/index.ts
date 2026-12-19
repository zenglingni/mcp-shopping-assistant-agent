/**
 * 服务端入口。
 *
 * 修复历史缺陷：原文件 `import './mcp-sse-server'` 引用了一个不存在的模块，
 * 导致 `npm run build` / `npm start` 必然失败。现直接调用 startServer()。
 */
import { startServer } from './app.js';

startServer().catch((error: unknown) => {
  console.error('服务启动失败:', error);
  process.exit(1);
});
