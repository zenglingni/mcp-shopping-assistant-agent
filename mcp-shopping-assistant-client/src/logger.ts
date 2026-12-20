/**
 * 客户端日志工具（与服务端保持一致的输出格式）。
 *
 * 之所以在客户端再实现一份，是为了让两个 npm 包保持独立、无跨包相对引用，
 * 避免发布/部署时出现路径依赖问题。
 */

/** 日志级别 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

/** 日志级别权重 */
const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

/** 日志器接口 */
export interface Logger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

/** 判断是否为合法日志级别 */
export function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === 'string' && value in LEVEL_WEIGHT;
}

/**
 * 解析日志级别，非法值回退到 fallback。
 *
 * @param raw 原始输入
 * @param fallback 回退级别
 */
export function parseLogLevel(raw: unknown, fallback: LogLevel = 'info'): LogLevel {
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase();
    if (isLogLevel(normalized)) return normalized;
  }
  return fallback;
}

/**
 * 创建日志器。
 *
 * 级别语义：只有"权重 ≥ 阈值"的日志才会输出，例如 level='warn' 时
 * debug/info 被丢弃；level='silent' 丢弃全部（测试默认）。
 * 输出格式统一为 `[ISO时间][LEVEL] message`，便于与服务端日志对齐检索。
 *
 * @param level 日志级别
 * @param sink 输出目标（测试可注入），默认 console
 * @returns Logger 实例；方法均无返回值、不抛异常
 */
export function createLogger(
  level: LogLevel = 'info',
  sink: Pick<Console, 'debug' | 'info' | 'warn' | 'error'> = console,
): Logger {
  const threshold = LEVEL_WEIGHT[level];

  const emit = (
    current: Exclude<LogLevel, 'silent'>,
    method: 'debug' | 'info' | 'warn' | 'error',
    message: string,
    args: unknown[],
  ): void => {
    if (LEVEL_WEIGHT[current] < threshold) return;
    sink[method](`[${new Date().toISOString()}][${current.toUpperCase()}] ${message}`, ...args);
  };

  return {
    debug: (message, ...args) => emit('debug', 'debug', message, args),
    info: (message, ...args) => emit('info', 'info', message, args),
    warn: (message, ...args) => emit('warn', 'warn', message, args),
    error: (message, ...args) => emit('error', 'error', message, args),
  };
}

/** 静默日志器（测试默认使用） */
export const silentLogger: Logger = createLogger('silent');
