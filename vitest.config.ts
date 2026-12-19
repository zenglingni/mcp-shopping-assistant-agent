/**
 * Vitest 测试底座配置（全项目统一）。
 *
 * 选型说明：
 * - Vitest 是 TypeScript 生态当前主流的大厂标准测试框架，原生支持 ESM + TS，
 *   与 Vite 生态一致，无需额外编译步骤，执行速度快；
 * - 覆盖率使用 @vitest/coverage-v8（V8 原生覆盖率，结果与 Node 运行时一致）；
 * - 阈值即"质量门禁"：分支 ≥ 85%、行 ≥ 90%、函数/语句 ≥ 85%/90%，
 *   任一不达标 `vitest run --coverage` 直接以非 0 退出码失败，从而阻断 CI / pre-commit。
 */
import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vitest/config';

/**
 * 自定义解析插件：把 NodeNext 风格的 `./xxx.js` 导入映射到源码 `./xxx.ts`。
 *
 * 背景：两个子包均为 `module: NodeNext`，源码中必须写 `.js` 后缀（编译后才存在），
 * 而 Vitest 直接运行 TS 源码时，Vite 默认不会做 `.js → .ts` 的映射。
 */
function resolveTsFromJs() {
  return {
    name: 'resolve-ts-from-js',
    enforce: 'pre' as const,
    /**
     * @param source 导入说明符
     * @param importer 发起导入的文件
     */
    resolveId(source: string, importer?: string) {
      if (!importer) return null;
      if (!source.startsWith('.') || !source.endsWith('.js')) return null;

      // 去掉 Vite 的查询串（如 ?v=xxx），再按 .ts 探测真实文件
      const importerPath = importer.split('?')[0];
      const candidate = path.resolve(path.dirname(importerPath), source.replace(/\.js$/, '.ts'));
      return fs.existsSync(candidate) ? candidate : null;
    },
  };
}

export default defineConfig({
  plugins: [resolveTsFromJs()],
  test: {
    // 全部测试运行在 Node 环境（本项目无浏览器端组件）
    environment: 'node',
    // 不注入全局变量，测试文件显式 import，避免隐式依赖
    globals: false,
    include: ['tests/**/*.test.ts'],
    // 每个用例后恢复 mock，防止测试之间相互污染
    restoreMocks: true,
    clearMocks: true,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // 串行执行文件，避免端口/全局状态冲突（性能用例内部自行并发）
    fileParallelism: false,
    reporters: ['default', 'json'],
    outputFile: {
      json: './reports/test-results.json',
    },
    coverage: {
      provider: 'v8',
      reporter: ['text', 'text-summary', 'html', 'lcov', 'json-summary'],
      reportsDirectory: './coverage',
      // 只统计两个主包的运行时代码（历史遗留副本 mcp-client / mcp-sse-server 不在本次范围）
      include: [
        'mcp-shopping-assistant-server/src/**/*.ts',
        'mcp-shopping-assistant-client/src/**/*.ts',
      ],
      exclude: [
        '**/node_modules/**',
        // 纯类型文件：不产生可执行语句
        '**/types.ts',
        '**/types/**',
        // 服务端入口：仅一行 bootstrap
        'mcp-shopping-assistant-server/src/index.ts',
        // 客户端进程入口：包含 readline / listen / 信号处理等副作用，
        // 其依赖的 config / llm / agent / web-server / mcp-connect 均有完整测试
        'mcp-shopping-assistant-client/src/cli-client.ts',
        'mcp-shopping-assistant-client/src/web-client.ts',
      ],
      thresholds: {
        // 大厂质量门禁硬指标
        branches: 85,
        lines: 90,
        functions: 85,
        statements: 90,
      },
    },
  },
});
