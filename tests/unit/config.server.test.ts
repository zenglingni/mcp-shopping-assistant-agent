/**
 * 单元测试：服务端配置解析（Streamable HTTP 版）。
 *
 * 覆盖正向、边界、异常三类场景：
 * - 正向：合法环境变量被正确解析；
 * - 边界：最小/最大端口、空字符串、仅空白字符、保活间隔为 0；
 * - 异常：非数字、越界数字、小数、非法日志级别、非法端点。
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_KEEP_ALIVE_MS,
  DEFAULT_MAX_MESSAGE_BYTES,
  DEFAULT_MAX_SESSIONS,
  DEFAULT_MCP_ENDPOINT,
  DEFAULT_PORT,
  DEFAULT_SESSION_IDLE_TIMEOUT_MS,
  loadServerConfig,
  parseAllowedOrigins,
  parseBoolean,
  parseEndpoint,
  parseNonNegativeInt,
  parsePort,
  parsePositiveInt,
} from '../../mcp-shopping-assistant-server/src/config.js';

describe('服务端配置 - parsePort', () => {
  it('未配置时返回默认端口 8083', () => {
    expect(parsePort(undefined)).toBe(DEFAULT_PORT);
    expect(DEFAULT_PORT).toBe(8083);
  });

  it('合法端口字符串应被解析为数字', () => {
    expect(parsePort('3000')).toBe(3000);
    expect(parsePort(' 65535 ')).toBe(65535);
  });

  it('边界端口 1 与 65535 合法，0 与 65536 非法', () => {
    expect(parsePort('1')).toBe(1);
    expect(parsePort('65535')).toBe(65535);
    expect(parsePort('0')).toBe(DEFAULT_PORT);
    expect(parsePort('65536')).toBe(DEFAULT_PORT);
  });

  it.each(['', '   ', 'abc', '80.5', '-1', 'NaN'])('非法端口 %j 应回退默认值', (raw) => {
    expect(parsePort(raw)).toBe(DEFAULT_PORT);
  });

  it('支持自定义回退值', () => {
    expect(parsePort('bad', 9000)).toBe(9000);
  });
});

describe('服务端配置 - parseAllowedOrigins', () => {
  it('未配置或 * 表示允许全部来源', () => {
    expect(parseAllowedOrigins(undefined)).toBe('*');
    expect(parseAllowedOrigins('*')).toBe('*');
    expect(parseAllowedOrigins('')).toBe('*');
    expect(parseAllowedOrigins('  ')).toBe('*');
  });

  it('逗号分隔列表应去除空白与空项', () => {
    expect(parseAllowedOrigins('http://a.com, https://b.com')).toEqual(['http://a.com', 'https://b.com']);
  });

  it('全为空项时应回退为允许全部', () => {
    expect(parseAllowedOrigins(' , , ')).toBe('*');
  });
});

describe('服务端配置 - parsePositiveInt', () => {
  it('在范围内时返回数值', () => {
    expect(parsePositiveInt('5000', 1000, 1000, 10_000)).toBe(5000);
  });

  it('越界或非法时回退', () => {
    expect(parsePositiveInt('999', 1000, 1000, 10_000)).toBe(1000);
    expect(parsePositiveInt('10001', 1000, 1000, 10_000)).toBe(1000);
    expect(parsePositiveInt('abc', 1000, 1000, 10_000)).toBe(1000);
    expect(parsePositiveInt(undefined, 1000, 1000, 10_000)).toBe(1000);
  });
});

describe('服务端配置 - parseNonNegativeInt', () => {
  it('允许 0（用于关闭保活）', () => {
    expect(parseNonNegativeInt('0', 15_000, 300_000)).toBe(0);
  });

  it('负数、越界与非数字应回退', () => {
    expect(parseNonNegativeInt('-1', 15_000, 300_000)).toBe(15_000);
    expect(parseNonNegativeInt('300001', 15_000, 300_000)).toBe(15_000);
    expect(parseNonNegativeInt('abc', 15_000, 300_000)).toBe(15_000);
    expect(parseNonNegativeInt(undefined, 15_000, 300_000)).toBe(15_000);
  });
});

describe('服务端配置 - parseBoolean', () => {
  it.each(['true', 'TRUE', '1', 'yes', 'on'])('%j 应解析为 true', (raw) => {
    expect(parseBoolean(raw, false)).toBe(true);
  });

  it.each(['false', 'FALSE', '0', 'no', 'off'])('%j 应解析为 false', (raw) => {
    expect(parseBoolean(raw, true)).toBe(false);
  });

  it('未配置或非法值应回退', () => {
    expect(parseBoolean(undefined, true)).toBe(true);
    expect(parseBoolean('maybe', false)).toBe(false);
  });
});

describe('服务端配置 - parseEndpoint', () => {
  it('合法路径原样返回，并去掉结尾斜杠', () => {
    expect(parseEndpoint('/mcp')).toBe('/mcp');
    expect(parseEndpoint(' /mcp/ ')).toBe('/mcp');
    expect(parseEndpoint('/')).toBe('/');
  });

  it('非法路径回退到默认端点', () => {
    expect(parseEndpoint(undefined)).toBe(DEFAULT_MCP_ENDPOINT);
    expect(parseEndpoint('')).toBe(DEFAULT_MCP_ENDPOINT);
    expect(parseEndpoint('mcp')).toBe(DEFAULT_MCP_ENDPOINT);
    expect(parseEndpoint('/m cp')).toBe(DEFAULT_MCP_ENDPOINT);
  });
});

describe('服务端配置 - loadServerConfig', () => {
  it('空环境下应使用全部默认值', () => {
    const config = loadServerConfig({});
    expect(config.port).toBe(DEFAULT_PORT);
    expect(config.allowedOrigins).toBe('*');
    expect(config.logLevel).toBe('info');
    expect(config.mcpEndpoint).toBe(DEFAULT_MCP_ENDPOINT);
    expect(config.keepAliveIntervalMs).toBe(DEFAULT_KEEP_ALIVE_MS);
    expect(config.maxMessageBytes).toBe(DEFAULT_MAX_MESSAGE_BYTES);
    expect(config.sessionIdleTimeoutMs).toBe(DEFAULT_SESSION_IDLE_TIMEOUT_MS);
    expect(config.maxSessions).toBe(DEFAULT_MAX_SESSIONS);
    expect(config.enableJsonResponse).toBe(false);
    expect(config.serverInfo).toEqual({
      name: 'mcp-shopping-assistant-server',
      version: '1.0.0',
    });
  });

  it('应完整读取合法环境变量', () => {
    const config = loadServerConfig({
      PORT: '9090',
      ALLOWED_ORIGINS: 'http://localhost:3000',
      LOG_LEVEL: 'DEBUG',
      MCP_ENDPOINT: '/rpc',
      SSE_KEEPALIVE_INTERVAL: '5000',
      MAX_MESSAGE_BYTES: '2048',
      MCP_SESSION_IDLE_TIMEOUT: '60000',
      MCP_MAX_SESSIONS: '8',
      MCP_JSON_RESPONSE: 'true',
      MCP_SERVER_NAME: 'custom-server',
      MCP_SERVER_VERSION: '2.0.0',
    });

    expect(config.port).toBe(9090);
    expect(config.allowedOrigins).toEqual(['http://localhost:3000']);
    // 大小写不敏感
    expect(config.logLevel).toBe('debug');
    expect(config.mcpEndpoint).toBe('/rpc');
    expect(config.keepAliveIntervalMs).toBe(5000);
    expect(config.maxMessageBytes).toBe(2048);
    expect(config.sessionIdleTimeoutMs).toBe(60_000);
    expect(config.maxSessions).toBe(8);
    expect(config.enableJsonResponse).toBe(true);
    expect(config.serverInfo).toEqual({ name: 'custom-server', version: '2.0.0' });
  });

  it('旧变量 HEARTBEAT_INTERVAL 仍可作为保活间隔的兼容别名', () => {
    expect(loadServerConfig({ HEARTBEAT_INTERVAL: '15000' }).keepAliveIntervalMs).toBe(15_000);
    // 新变量优先
    expect(
      loadServerConfig({ HEARTBEAT_INTERVAL: '15000', SSE_KEEPALIVE_INTERVAL: '3000' })
        .keepAliveIntervalMs,
    ).toBe(3000);
  });

  it('非法值应整体回退，不能抛出异常', () => {
    const config = loadServerConfig({
      PORT: 'not-a-port',
      LOG_LEVEL: 'verbose',
      MCP_ENDPOINT: 'invalid',
      SSE_KEEPALIVE_INTERVAL: '-5',
      MAX_MESSAGE_BYTES: '999999999',
      MCP_SESSION_IDLE_TIMEOUT: '100',
      MCP_MAX_SESSIONS: '0',
      MCP_JSON_RESPONSE: 'maybe',
    });

    expect(config.port).toBe(DEFAULT_PORT);
    expect(config.logLevel).toBe('info');
    expect(config.mcpEndpoint).toBe(DEFAULT_MCP_ENDPOINT);
    expect(config.keepAliveIntervalMs).toBe(DEFAULT_KEEP_ALIVE_MS);
    expect(config.maxMessageBytes).toBe(DEFAULT_MAX_MESSAGE_BYTES);
    expect(config.sessionIdleTimeoutMs).toBe(DEFAULT_SESSION_IDLE_TIMEOUT_MS);
    expect(config.maxSessions).toBe(DEFAULT_MAX_SESSIONS);
    expect(config.enableJsonResponse).toBe(false);
  });
});
