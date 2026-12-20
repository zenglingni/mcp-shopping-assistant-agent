/**
 * 单元测试：客户端配置（DeepSeek 接入）。
 *
 * 重点验证：
 * - 三个 DeepSeek 环境变量被正确映射；
 * - Base URL 规范化（去尾斜杠、补协议）；
 * - 缺少 API Key 时快速失败且错误信息含操作指引；
 * - 非法数值/地址不会导致崩溃。
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DEEPSEEK_BASE_URL,
  DEFAULT_DEEPSEEK_MODEL,
  DEFAULT_MCP_SERVER_URL,
  DEFAULT_WEB_PORT,
  assertLlmConfig,
  loadConfig,
  normalizeBaseUrl,
  normalizeServerUrl,
  parseFloatInRange,
  parsePositiveInt,
} from '../../mcp-shopping-assistant-client/src/config.js';

describe('客户端配置 - DeepSeek 默认值', () => {
  it('默认模型应为 deepseek-chat，默认地址应为官方地址', () => {
    expect(DEFAULT_DEEPSEEK_MODEL).toBe('deepseek-chat');
    expect(DEFAULT_DEEPSEEK_BASE_URL).toBe('https://api.deepseek.com');
  });

  it('空环境应使用默认值，且 apiKey 为空字符串', () => {
    const config = loadConfig({});
    expect(config.llm.apiKey).toBe('');
    expect(config.llm.baseUrl).toBe(DEFAULT_DEEPSEEK_BASE_URL);
    expect(config.llm.model).toBe(DEFAULT_DEEPSEEK_MODEL);
    expect(config.llm.maxTokens).toBe(4096);
    expect(config.llm.temperature).toBe(0.3);
    expect(config.llm.timeoutMs).toBe(60_000);
    expect(config.mcp.serverUrl).toBe(new URL(DEFAULT_MCP_SERVER_URL).toString());
    expect(config.web.port).toBe(DEFAULT_WEB_PORT);
    expect(config.logLevel).toBe('info');
  });

  it('应正确读取 DEEPSEEK_API_KEY / BASE_URL / MODEL', () => {
    const config = loadConfig({
      DEEPSEEK_API_KEY: '  sk-test-key  ',
      DEEPSEEK_BASE_URL: 'https://api.deepseek.com/',
      DEEPSEEK_MODEL: 'deepseek-chat',
    });

    expect(config.llm.apiKey).toBe('sk-test-key');
    expect(config.llm.baseUrl).toBe('https://api.deepseek.com');
    expect(config.llm.model).toBe('deepseek-chat');
  });
});

describe('客户端配置 - normalizeBaseUrl', () => {
  it('应去掉结尾斜杠', () => {
    expect(normalizeBaseUrl('https://api.deepseek.com///')).toBe('https://api.deepseek.com');
  });

  it('缺少协议时应补 https://', () => {
    expect(normalizeBaseUrl('api.deepseek.com')).toBe('https://api.deepseek.com');
  });

  it('应保留 /v1 路径', () => {
    expect(normalizeBaseUrl('https://api.deepseek.com/v1/')).toBe('https://api.deepseek.com/v1');
  });

  it('空值应回退默认地址', () => {
    expect(normalizeBaseUrl(undefined)).toBe(DEFAULT_DEEPSEEK_BASE_URL);
    expect(normalizeBaseUrl('   ')).toBe(DEFAULT_DEEPSEEK_BASE_URL);
  });
});

describe('客户端配置 - normalizeServerUrl', () => {
  it('默认地址应为 Streamable HTTP 端点', () => {
    expect(DEFAULT_MCP_SERVER_URL).toBe('http://localhost:8083/mcp');
  });

  it('合法 http/https 地址应被保留', () => {
    expect(normalizeServerUrl('http://localhost:8083/mcp')).toBe('http://localhost:8083/mcp');
  });

  it('非法地址应回退默认值', () => {
    expect(normalizeServerUrl('not-a-url')).toBe(new URL(DEFAULT_MCP_SERVER_URL).toString());
    expect(normalizeServerUrl('')).toBe(new URL(DEFAULT_MCP_SERVER_URL).toString());
  });

  it('非 http/https 协议应回退（安全边界）', () => {
    expect(normalizeServerUrl('file:///etc/passwd')).toBe(new URL(DEFAULT_MCP_SERVER_URL).toString());
    expect(normalizeServerUrl('ftp://example.com')).toBe(new URL(DEFAULT_MCP_SERVER_URL).toString());
  });
});

describe('客户端配置 - 数值解析', () => {
  it('parsePositiveInt 应处理合法/越界/非法值', () => {
    expect(parsePositiveInt('2048', 4096, 1, 8192)).toBe(2048);
    expect(parsePositiveInt('0', 4096, 1, 8192)).toBe(4096);
    expect(parsePositiveInt('99999', 4096, 1, 8192)).toBe(4096);
    expect(parsePositiveInt('abc', 4096, 1, 8192)).toBe(4096);
  });

  it('parseFloatInRange 应处理合法/越界/非法值', () => {
    expect(parseFloatInRange('0.7', 0.3, 0, 2)).toBe(0.7);
    expect(parseFloatInRange('-1', 0.3, 0, 2)).toBe(0.3);
    expect(parseFloatInRange('3', 0.3, 0, 2)).toBe(0.3);
    expect(parseFloatInRange('abc', 0.3, 0, 2)).toBe(0.3);
    expect(parseFloatInRange(undefined, 0.3, 0, 2)).toBe(0.3);
  });

  it('应读取 LLM 参数覆盖值', () => {
    const config = loadConfig({
      LLM_MAX_TOKENS: '1024',
      LLM_TEMPERATURE: '0.9',
      LLM_TIMEOUT_MS: '5000',
      PORT: '4000',
      LOG_LEVEL: 'warn',
    });
    expect(config.llm.maxTokens).toBe(1024);
    expect(config.llm.temperature).toBe(0.9);
    expect(config.llm.timeoutMs).toBe(5000);
    expect(config.web.port).toBe(4000);
    expect(config.logLevel).toBe('warn');
  });

  it('应读取 MCP 传输参数覆盖值', () => {
    const config = loadConfig({
      MCP_SERVER_URL: 'http://localhost:9000/mcp',
      MCP_REQUEST_TIMEOUT_MS: '30000',
      MCP_CONNECT_TIMEOUT_MS: '3000',
      MCP_MAX_RETRIES: '5',
      MCP_RETRY_BASE_DELAY_MS: '200',
      MCP_MAX_EVENT_BYTES: '2048',
      MCP_HIGH_WATER_MARK: '16',
      MCP_KEEP_ALIVE_MAX_SOCKETS: '4',
    });

    expect(config.mcp).toMatchObject({
      serverUrl: 'http://localhost:9000/mcp',
      requestTimeoutMs: 30_000,
      connectTimeoutMs: 3_000,
      maxRetries: 5,
      retryBaseDelayMs: 200,
      maxEventBytes: 2048,
      highWaterMark: 16,
      keepAliveMaxSockets: 4,
    });
  });

  it('非法 MCP 传输参数应回退到安全默认值', () => {
    const config = loadConfig({
      MCP_REQUEST_TIMEOUT_MS: '-1',
      MCP_CONNECT_TIMEOUT_MS: 'abc',
      MCP_MAX_RETRIES: '99',
      MCP_RETRY_BASE_DELAY_MS: '0',
      MCP_MAX_EVENT_BYTES: '10',
      MCP_HIGH_WATER_MARK: '0',
      MCP_KEEP_ALIVE_MAX_SOCKETS: '999',
    });

    expect(config.mcp.requestTimeoutMs).toBe(60_000);
    expect(config.mcp.connectTimeoutMs).toBe(10_000);
    expect(config.mcp.maxRetries).toBe(2);
    expect(config.mcp.retryBaseDelayMs).toBe(500);
    expect(config.mcp.maxEventBytes).toBe(4 * 1024 * 1024);
    expect(config.mcp.highWaterMark).toBe(256);
    expect(config.mcp.keepAliveMaxSockets).toBe(8);
  });
});

describe('客户端配置 - assertLlmConfig', () => {
  it('缺少 API Key 时应抛出含配置指引的异常', () => {
    const config = loadConfig({});
    expect(() => assertLlmConfig(config)).toThrowError(/DEEPSEEK_API_KEY/);
  });

  it('配置完整时不应抛异常', () => {
    const config = loadConfig({ DEEPSEEK_API_KEY: 'sk-test' });
    expect(() => assertLlmConfig(config)).not.toThrow();
  });
});
