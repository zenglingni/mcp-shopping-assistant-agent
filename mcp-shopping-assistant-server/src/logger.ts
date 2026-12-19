/**
 * 轻量级分级日志工具。
 *
 * 设计目标：
 * 1. 可测试：通过 createLogger(level) 注入不同级别，测试中可直接使用 silent 级别，
 *    避免日志污染断言输出。
 * 2. 无第三方依赖：避免为日志引入额外依赖造成版本冲突。
 * 3. 统一格式：所有日志都带 ISO 时间戳与级别前缀，方便排查问题。
 */

/** 日志级别（silent 表示完全静默，常用于测试） */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

/** 日志级别优先级，数值越大越"严重" */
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

/**
 * 判断给定的字符串是否是合法日志级别。
 *
 * @param value 待判断的值（通常来自环境变量，可能是 undefined）
 */
export function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === 'string' && value in LEVEL_WEIGHT;
}

/**
 * 把任意输入解析为合法日志级别。
 *
 * @param raw 原始输入（如 process.env.LOG_LEVEL）
 * @param fallback 无法识别时使用的默认级别
 */
export function parseLogLevel(raw: unknown, fallback: LogLevel = 'info'): LogLevel {
  // 环境变量通常为小写，这里统一转小写后匹配，兼容 "INFO" 这类写法
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase();
    if (isLogLevel(normalized)) return normalized;
  }
  return fallback;
}

/**
 * 创建日志器。
 *
 * @param level 当前日志级别，低于该级别的日志会被丢弃
 * @param sink 输出目标，默认使用 console，测试中可注入自定义实现
 */
export function createLogger(
  level: LogLevel = 'info',
  sink: Pick<Console, 'debug' | 'info' | 'warn' | 'error'> = console,
): Logger {
  const threshold = LEVEL_WEIGHT[level];

  /** 按级别输出，未达到阈值时直接返回 */
  const emit = (
    current: Exclude<LogLevel, 'silent'>,
    method: 'debug' | 'info' | 'warn' | 'error',
    message: string,
    args: unknown[],
  ): void => {
    if (LEVEL_WEIGHT[current] < threshold) return;
    const prefix = `[${new Date().toISOString()}][${current.toUpperCase()}]`;
    sink[method](`${prefix} ${message}`, ...args);
  };

  return {
    debug: (message, ...args) => emit('debug', 'debug', message, args),
    info: (message, ...args) => emit('info', 'info', message, args),
    warn: (message, ...args) => emit('warn', 'warn', message, args),
    error: (message, ...args) => emit('error', 'error', message, args),
  };
}

/** 默认日志器（级别由 config.ts 中的 serverConfig.logLevel 决定） */
export const silentLogger: Logger = createLogger('silent');
