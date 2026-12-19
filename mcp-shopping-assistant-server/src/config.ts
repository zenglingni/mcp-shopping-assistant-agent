/**
 * 服务端配置加载器。
 *
 * 修复的历史问题：
 * 1. 原项目从未执行 dotenv 加载，导致 .env 中的 PORT / ALLOWED_ORIGINS 实际不生效；
 * 2. 原代码直接使用 `process.env.PORT || 8083`，非法端口（如 "abc"）会一路透传到
 *    app.listen 并抛出难以定位的异常；
 * 3. CORS 配置在 app.ts 与 config.ts 中重复定义两套，容易出现行为不一致。
 *
 * 现在统一由 loadServerConfig 解析并校验，测试可传入自定义 env 对象验证边界场景。
 */
import 'dotenv/config';
import { LogLevel, parseLogLevel } from './logger.js';

/** 服务端运行期配置 */
export interface ServerConfig {
  /** HTTP 监听端口 */
  port: number;
  /** CORS 允许的来源；'*' 表示允许全部 */
  allowedOrigins: string[] | '*';
  /** 日志级别 */
  logLevel: LogLevel;
  /** SSE 心跳间隔（毫秒） */
  heartbeatIntervalMs: number;
  /** 单个 MCP 消息允许的最大体积（字节），用于输入校验与防攻击 */
  maxMessageBytes: number;
  /** MCP 服务元信息 */
  serverInfo: {
    name: string;
    version: string;
  };
}

/** 默认端口（与原项目保持一致，避免破坏既有启动脚本） */
export const DEFAULT_PORT = 8083;

/** 默认单条消息体积上限：1MB。MCP 工具调用参数远小于该值 */
export const DEFAULT_MAX_MESSAGE_BYTES = 1024 * 1024;

/**
 * 解析端口号。
 *
 * 合法范围：1 ~ 65535 的整数；非法输入回退到 fallback，保证服务不会因脏配置崩溃。
 *
 * @param raw 原始环境变量值
 * @param fallback 回退端口
 */
export function parsePort(raw: string | undefined, fallback: number = DEFAULT_PORT): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) return fallback;
  return value;
}

/**
 * 解析 CORS 允许来源。
 *
 * - 未配置或配置为 "*" → 返回 '*'（允许所有来源）
 * - 逗号分隔的列表 → 去除空白项后返回数组
 *
 * @param raw 原始环境变量值，例如 "http://localhost:3000,https://example.com"
 */
export function parseAllowedOrigins(raw: string | undefined): string[] | '*' {
  if (raw === undefined) return '*';
  const normalized = raw.trim();
  if (normalized === '' || normalized === '*') return '*';
  const origins = normalized
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return origins.length > 0 ? origins : '*';
}

/**
 * 解析正整数配置（用于心跳间隔、消息体积上限等）。
 *
 * @param raw 原始环境变量值
 * @param fallback 回退值
 * @param min 允许的最小值（含）
 * @param max 允许的最大值（含）
 */
export function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) return fallback;
  return value;
}

/**
 * 从环境变量加载并校验服务端配置。
 *
 * @param env 环境变量对象，默认 process.env；测试中可传入构造的对象
 */
export function loadServerConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  return {
    port: parsePort(env.PORT),
    allowedOrigins: parseAllowedOrigins(env.ALLOWED_ORIGINS),
    logLevel: parseLogLevel(env.LOG_LEVEL, 'info'),
    heartbeatIntervalMs: parsePositiveInt(env.HEARTBEAT_INTERVAL, 30_000, 1_000, 300_000),
    maxMessageBytes: parsePositiveInt(
      env.MAX_MESSAGE_BYTES,
      DEFAULT_MAX_MESSAGE_BYTES,
      1024,
      10 * 1024 * 1024,
    ),
    serverInfo: {
      name: env.MCP_SERVER_NAME?.trim() || 'mcp-shopping-assistant-server',
      version: env.MCP_SERVER_VERSION?.trim() || '1.0.0',
    },
  };
}

/** 默认配置实例（模块加载时读取一次环境变量） */
export const serverConfig: ServerConfig = loadServerConfig();
