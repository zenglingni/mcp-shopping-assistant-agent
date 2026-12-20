/**
 * 集成测试：MCP Streamable HTTP 协议一致性。
 *
 * 直接使用原始 HTTP 请求构造 JSON-RPC 报文，逐条断言协议行为，不依赖 SDK 客户端，
 * 从而确保服务端实现符合 MCP 2025-03-26 Streamable HTTP 规范：
 * - initialize 建链与会话头（Mcp-Session-Id）；
 * - notifications/initialized 通知（202 Accepted）；
 * - tools/list、tools/call 的 SSE 响应形态；
 * - DELETE 主动终止会话；
 * - 缺失/非法会话、Accept 协商、会话上限、空闲回收、JSON 响应模式等边界。
 */
import type { AddressInfo } from 'node:net';
import type { Server as HttpServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp, type AppDependencies, type CreatedApp } from '../../mcp-shopping-assistant-server/src/app.js';
import { silentLogger } from '../../mcp-shopping-assistant-server/src/logger.js';
import { ShoppingService } from '../../mcp-shopping-assistant-server/src/services/inventory-service.js';
import type { ServerConfig } from '../../mcp-shopping-assistant-server/src/config.js';

/** 协议测试使用的 Accept：规范要求同时声明 JSON 与 SSE */
const ACCEPT = 'application/json, text/event-stream';

/** 标准 initialize 报文 */
const INITIALIZE_MESSAGE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'protocol-test', version: '1.0.0' },
  },
};

/** 基础配置 */
function baseConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    port: 0,
    allowedOrigins: '*',
    logLevel: 'silent',
    mcpEndpoint: '/mcp',
    keepAliveIntervalMs: 0,
    maxMessageBytes: 1024 * 1024,
    sessionIdleTimeoutMs: 60_000,
    maxSessions: 100,
    enableJsonResponse: false,
    serverInfo: { name: 'protocol-server', version: '9.9.9' },
    ...overrides,
  };
}

/** 轻量测试夹具：直接使用 createApp，便于访问会话管理器 */
interface Fixture {
  created: CreatedApp;
  server: HttpServer;
  baseUrl: string;
  close: () => Promise<void>;
}

/**
 * 启动一个可观测的测试服务。
 *
 * @param overrides 配置覆盖
 * @param createServer 可注入的 MCP 服务工厂（用于异常分支）
 */
async function launch(
  overrides: Partial<ServerConfig> = {},
  createServer?: AppDependencies['createServer'],
): Promise<Fixture> {
  const created = createApp({
    config: baseConfig(overrides),
    logger: silentLogger,
    service: new ShoppingService(),
    createServer,
  });

  const server = await new Promise<HttpServer>((resolve) => {
    const httpServer = created.app.listen(0, () => resolve(httpServer));
  });
  const { port } = server.address() as AddressInfo;

  return {
    created,
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      await created.closeAllSessions();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

/**
 * 解析 SSE 响应体中的 JSON-RPC 消息。
 *
 * MCP 在 SSE 模式下每个事件形如：
 *   event: message
 *   data: {"jsonrpc":"2.0",...}
 */
function parseSseMessages(text: string): Array<Record<string, any>> {
  return text
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter((data) => data !== '')
    .map((data) => JSON.parse(data) as Record<string, any>);
}

/** 发送 initialize 并返回会话 ID */
async function initialize(baseUrl: string): Promise<{ sessionId: string; body: request.Response }> {
  const response = await request(baseUrl)
    .post('/mcp')
    .set('Accept', ACCEPT)
    .set('Content-Type', 'application/json')
    .send(INITIALIZE_MESSAGE)
    .expect(200);

  const sessionId = response.headers['mcp-session-id'];
  expect(typeof sessionId).toBe('string');
  return { sessionId, body: response };
}

/** 在已建立的会话上发送 JSON-RPC 请求 */
function rpc(baseUrl: string, sessionId: string, body: Record<string, unknown>) {
  return request(baseUrl)
    .post('/mcp')
    .set('Accept', ACCEPT)
    .set('Content-Type', 'application/json')
    .set('Mcp-Session-Id', sessionId)
    .set('MCP-Protocol-Version', '2025-06-18')
    .send(body);
}

describe('Streamable HTTP - 会话生命周期', () => {
  it('initialize 应返回会话 ID、服务信息与 SSE 响应', async () => {
    const fixture = await launch();
    try {
      const { sessionId, body } = await initialize(fixture.baseUrl);

      expect(sessionId).not.toBe('');
      expect(body.headers['content-type']).toContain('text/event-stream');

      const messages = parseSseMessages(body.text);
      expect(messages).toHaveLength(1);
      expect(messages[0].id).toBe(1);
      expect(messages[0].result.serverInfo).toEqual({ name: 'protocol-server', version: '9.9.9' });
      expect(messages[0].result.protocolVersion).toBeTruthy();
      expect(fixture.created.sessionManager.size).toBe(1);
    } finally {
      await fixture.close();
    }
  });

  it('initialize 后可发送 initialized 通知（202）并调用 tools/list', async () => {
    const fixture = await launch();
    try {
      const { sessionId } = await initialize(fixture.baseUrl);

      await request(fixture.baseUrl)
        .post('/mcp')
        .set('Accept', ACCEPT)
        .set('Content-Type', 'application/json')
        .set('Mcp-Session-Id', sessionId)
        .send({ jsonrpc: '2.0', method: 'notifications/initialized' })
        .expect(202);

      const response = await rpc(fixture.baseUrl, sessionId, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
      }).expect(200);

      const messages = parseSseMessages(response.text);
      const toolNames = (messages[0].result.tools as Array<{ name: string }>).map((tool) => tool.name);
      expect(toolNames).toHaveLength(4);
      expect(toolNames).toContain('purchase');
    } finally {
      await fixture.close();
    }
  });

  it('DELETE /mcp 应终止会话，后续请求返回 404', async () => {
    const fixture = await launch();
    try {
      const { sessionId } = await initialize(fixture.baseUrl);

      await request(fixture.baseUrl)
        .delete('/mcp')
        .set('Mcp-Session-Id', sessionId)
        .expect(200);

      expect(fixture.created.sessionManager.size).toBe(0);

      const response = await rpc(fixture.baseUrl, sessionId, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/list',
      }).expect(404);

      expect(response.body.error).toMatchObject({ code: -32001 });
    } finally {
      await fixture.close();
    }
  });

  it('空闲超时的会话应被回收，旧会话请求返回 404', async () => {
    const fixture = await launch({ sessionIdleTimeoutMs: 10_000 });
    try {
      const { sessionId } = await initialize(fixture.baseUrl);
      expect(fixture.created.sessionManager.size).toBe(1);

      // 注入"未来时间"，精确触发空闲回收，不依赖真实等待
      const reclaimed = await fixture.created.sessionManager.sweepIdleSessions(Date.now() + 20_000);
      expect(reclaimed).toBe(1);
      expect(fixture.created.sessionManager.size).toBe(0);

      await rpc(fixture.baseUrl, sessionId, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/list',
      }).expect(404);
    } finally {
      await fixture.close();
    }
  });

  it('会话数达到上限时应拒绝新的 initialize（503）', async () => {
    const fixture = await launch({ maxSessions: 1 });
    try {
      await initialize(fixture.baseUrl);

      const response = await request(fixture.baseUrl)
        .post('/mcp')
        .set('Accept', ACCEPT)
        .set('Content-Type', 'application/json')
        .send({ ...INITIALIZE_MESSAGE, id: 99 })
        .expect(503);

      expect(response.body.error).toMatchObject({ code: -32000 });
      expect(fixture.created.sessionManager.size).toBe(1);
    } finally {
      await fixture.close();
    }
  });
});

describe('Streamable HTTP - 协议边界与错误处理', () => {
  it('缺少 Accept: text/event-stream 时返回 406', async () => {
    const fixture = await launch();
    try {
      const response = await request(fixture.baseUrl)
        .post('/mcp')
        .set('Accept', 'application/json')
        .set('Content-Type', 'application/json')
        .send(INITIALIZE_MESSAGE)
        .expect(406);

      expect(response.body.error.code).toBe(-32000);
      // 初始化失败不能残留会话
      expect(fixture.created.sessionManager.size).toBe(0);
    } finally {
      await fixture.close();
    }
  });

  it('无会话且非 initialize 的 POST 应返回 400', async () => {
    const fixture = await launch();
    try {
      const response = await request(fixture.baseUrl)
        .post('/mcp')
        .set('Accept', ACCEPT)
        .set('Content-Type', 'application/json')
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
        .expect(400);

      expect(response.body.error).toMatchObject({ code: -32600, message: '首个请求必须是 initialize' });
    } finally {
      await fixture.close();
    }
  });

  it('无会话的 GET / DELETE 应返回 400', async () => {
    const fixture = await launch();
    try {
      await request(fixture.baseUrl).get('/mcp').set('Accept', ACCEPT).expect(400);
      await request(fixture.baseUrl).delete('/mcp').expect(400);
    } finally {
      await fixture.close();
    }
  });

  it('未知会话 ID 应返回 404', async () => {
    const fixture = await launch();
    try {
      const response = await rpc(fixture.baseUrl, 'not-exist-session', {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/list',
      }).expect(404);

      expect(response.body.error).toMatchObject({ code: -32001 });
    } finally {
      await fixture.close();
    }
  });

  it('不支持的 MCP-Protocol-Version 应返回 400', async () => {
    const fixture = await launch();
    try {
      const { sessionId } = await initialize(fixture.baseUrl);

      const response = await request(fixture.baseUrl)
        .post('/mcp')
        .set('Accept', ACCEPT)
        .set('Content-Type', 'application/json')
        .set('Mcp-Session-Id', sessionId)
        .set('MCP-Protocol-Version', '1999-01-01')
        .send({ jsonrpc: '2.0', id: 6, method: 'tools/list' })
        .expect(400);

      expect(response.body.error.code).toBe(-32000);
    } finally {
      await fixture.close();
    }
  });

  it('MCP 服务创建失败时应返回 500 且不泄露堆栈', async () => {
    const fixture = await launch({}, () => {
      throw new Error('模拟 MCP 服务创建失败');
    });
    try {
      const response = await request(fixture.baseUrl)
        .post('/mcp')
        .set('Accept', ACCEPT)
        .set('Content-Type', 'application/json')
        .send(INITIALIZE_MESSAGE)
        .expect(500);

      expect(response.body.error).toMatchObject({ code: -32603, message: '服务器内部错误' });
      expect(JSON.stringify(response.body)).not.toContain('模拟 MCP 服务创建失败');
    } finally {
      await fixture.close();
    }
  });

  it('批量数组形式的 initialize 也应被识别', async () => {
    const fixture = await launch();
    try {
      const response = await request(fixture.baseUrl)
        .post('/mcp')
        .set('Accept', ACCEPT)
        .set('Content-Type', 'application/json')
        .send([INITIALIZE_MESSAGE])
        .expect(200);

      expect(response.headers['mcp-session-id']).toBeTruthy();
    } finally {
      await fixture.close();
    }
  });
});

describe('Streamable HTTP - 传输编码兼容', () => {
  it('MCP_JSON_RESPONSE=true 时以 application/json 直接返回结果', async () => {
    const fixture = await launch({ enableJsonResponse: true });
    try {
      const response = await request(fixture.baseUrl)
        .post('/mcp')
        .set('Accept', ACCEPT)
        .set('Content-Type', 'application/json')
        .send(INITIALIZE_MESSAGE)
        .expect(200);

      expect(response.headers['content-type']).toContain('application/json');
      expect(response.body.result.serverInfo).toEqual({ name: 'protocol-server', version: '9.9.9' });

      const sessionId = response.headers['mcp-session-id'];
      const toolsResponse = await rpc(fixture.baseUrl, sessionId, {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/list',
      }).expect(200);

      expect(Array.isArray(toolsResponse.body.result.tools)).toBe(true);
      expect(toolsResponse.body.result.tools).toHaveLength(4);
    } finally {
      await fixture.close();
    }
  });

  it('tools/call 应返回工具内容，且不影响会话后续请求', async () => {
    const fixture = await launch();
    try {
      const { sessionId } = await initialize(fixture.baseUrl);

      const response = await rpc(fixture.baseUrl, sessionId, {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'getProducts', arguments: {} },
      }).expect(200);

      const messages = parseSseMessages(response.text);
      const content = messages[0].result.content as Array<{ type: string; text: string }>;
      const products = JSON.parse(content[0].text) as unknown[];
      expect(products).toHaveLength(14);

      // 会话仍然有效
      const second = await rpc(fixture.baseUrl, sessionId, {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/list',
      }).expect(200);
      expect(parseSseMessages(second.text)[0].result.tools).toHaveLength(4);
    } finally {
      await fixture.close();
    }
  });
});
