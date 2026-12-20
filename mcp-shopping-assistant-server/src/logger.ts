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

/**
 * 日志级别优先级，数值越大越"严重"。
 *
 * 之所以用数值权重而不是数组下标：阈值判断只需一次数值比较，
 * 且新增级别时不必关心枚举顺序。silent 取 100 是为了高于所有真实级别，
 * 使 `LEVEL_WEIGHT[current] < threshold` 恒成立，从而过滤掉全部输出。
 */
const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

/**
 * 日志器接口。
 *
 * 统一使用 `(message: string, ...args: unknown[])` 形态，与 console 的用法保持兼容，
 * 这样业务代码里的 logger 可以直接替换成 console 而不需要改调用点。
 */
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
  // 创建时固化阈值：日志级别是启动期配置，运行期不会变更，避免每次输出都查表
  const threshold = LEVEL_WEIGHT[level];

  /**
   * 按级别输出，未达到阈值时直接返回。
   *
   * 注意 current 排除了 'silent'：silent 不是可输出的级别，只是阈值使用的高权重值，
   * 从类型上就禁掉，避免出现 `logger.silent()` 这种无意义的调用。
   */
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

  // 每个级别分别绑定对应的 console 方法，保证 debug 打到 stdout、error 打到 stderr 等原有行为不变
  return {
    debug: (message, ...args) => emit('debug', 'debug', message, args),
    info: (message, ...args) => emit('info', 'info', message, args),
    warn: (message, ...args) => emit('warn', 'warn', message, args),
    error: (message, ...args) => emit('error', 'error', message, args),
  };
}

/**
 * 静默日志器：所有输出都被丢弃。
 *
 * 用于测试或需要完全关闭日志的场景（例如注入到被测组件时），
 * 与"默认日志器"区分开——后者由 app.ts 通过 createLogger(config.logLevel) 生成，
 * 级别取决于环境变量 LOG_LEVEL。
 */
export const silentLogger: Logger = createLogger('silent');
