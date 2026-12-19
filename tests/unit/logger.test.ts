/**
 * 单元测试：日志工具（服务端 + 客户端两套实现行为一致）。
 *
 * 覆盖点：
 * - 日志级别解析（大小写、非法值回退）；
 * - 级别阈值过滤（info 级别不输出 debug）；
 * - silent 级别完全静默；
 * - 输出格式包含 ISO 时间戳与级别前缀；
 * - 额外参数原样透传。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  createLogger as createServerLogger,
  isLogLevel,
  parseLogLevel,
} from '../../mcp-shopping-assistant-server/src/logger.js';
import { createLogger as createClientLogger } from '../../mcp-shopping-assistant-client/src/logger.js';

/** 创建可观测的 sink */
function createSink() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

describe.each([
  ['服务端日志器', createServerLogger],
  ['客户端日志器', createClientLogger],
])('%s', (_name, createLogger) => {
  it('info 级别应过滤 debug，但放行 info/warn/error', () => {
    const sink = createSink();
    const logger = createLogger('info', sink);

    logger.debug('debug-msg');
    logger.info('info-msg');
    logger.warn('warn-msg');
    logger.error('error-msg');

    expect(sink.debug).not.toHaveBeenCalled();
    expect(sink.info).toHaveBeenCalledTimes(1);
    expect(sink.warn).toHaveBeenCalledTimes(1);
    expect(sink.error).toHaveBeenCalledTimes(1);
  });

  it('debug 级别应放行所有日志', () => {
    const sink = createSink();
    const logger = createLogger('debug', sink);

    logger.debug('d');
    logger.info('i');
    logger.warn('w');
    logger.error('e');

    expect(sink.debug).toHaveBeenCalledTimes(1);
    expect(sink.info).toHaveBeenCalledTimes(1);
    expect(sink.warn).toHaveBeenCalledTimes(1);
    expect(sink.error).toHaveBeenCalledTimes(1);
  });

  it('silent 级别应完全静默', () => {
    const sink = createSink();
    const logger = createLogger('silent', sink);

    logger.debug('d');
    logger.info('i');
    logger.warn('w');
    logger.error('e');

    expect(sink.debug).not.toHaveBeenCalled();
    expect(sink.info).not.toHaveBeenCalled();
    expect(sink.warn).not.toHaveBeenCalled();
    expect(sink.error).not.toHaveBeenCalled();
  });

  it('日志前缀应包含 ISO 时间戳与级别', () => {
    const sink = createSink();
    const logger = createLogger('info', sink);

    logger.info('hello');

    const [message] = sink.info.mock.calls[0] as [string, ...unknown[]];
    expect(message).toMatch(/^\[\d{4}-\d{2}-\d{2}T[\d:.]+Z\]\[INFO\] hello$/);
  });

  it('额外参数应原样透传', () => {
    const sink = createSink();
    const logger = createLogger('info', sink);
    const extra = { foo: 'bar' };

    logger.error('failed', extra);

    expect(sink.error).toHaveBeenCalledWith(expect.stringContaining('failed'), extra);
  });
});

describe('日志级别解析', () => {
  it('合法级别（含大写/空白）应被识别', () => {
    expect(parseLogLevel('debug')).toBe('debug');
    expect(parseLogLevel(' WARN ')).toBe('warn');
    expect(parseLogLevel('error')).toBe('error');
    expect(parseLogLevel('silent')).toBe('silent');
  });

  it('非法值应回退到指定级别', () => {
    expect(parseLogLevel('verbose')).toBe('info');
    expect(parseLogLevel(undefined)).toBe('info');
    expect(parseLogLevel(123)).toBe('info');
    expect(parseLogLevel('verbose', 'warn')).toBe('warn');
  });

  it('isLogLevel 应正确判断', () => {
    expect(isLogLevel('info')).toBe(true);
    expect(isLogLevel('INFO')).toBe(false);
    expect(isLogLevel(null)).toBe(false);
  });
});
