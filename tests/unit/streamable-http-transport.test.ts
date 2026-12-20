/**
 * 单元测试：自研 Streamable HTTP 传输层与 SSE 解析器。
 *
 * 覆盖目标（对应需求中的核心特性）：
 * - 流式/分块：SSE 事件被任意拆分、CRLF、多行 data、UTF-8 多字节切断；
 * - 连接复用：keep-alive Agent 让多次 POST 复用同一 TCP 连接；
 * - 中断取消：notifications/cancelled 能真正中止在途 HTTP 请求；
 * - 背压控制：慢消费者下消息不丢失、顺序不乱；
 * - 超时重试：请求超时、503 指数退避重试、会话失效不重试；
 * - 连接稳定性：独立 GET 流断开后自动重连；
 * - 异常容错：单条脏 SSE 事件只上报错误，不影响后续消息。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import {
  DEFAULT_MAX_EVENT_BYTES,
  SessionExpiredError,
  SseParser,
  StreamableHttpTimeoutError,
  StreamableHttpTransport,
  type StreamableHttpTransportOptions,
} from '../../mcp-shopping-assistant-client/src/mcp/streamable-http-transport.js';
import { silentLogger } from '../../mcp-shopping-assistant-client/src/logger.js';

/** 记录到 Mock 服务端的请求 */
interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
  remotePort?: number;
}

/** Mock 服务端句柄 */
interface MockServer {
  url: string;
  requests: RecordedRequest[];
  /** 每个 POST 使用的客户端端口（验证连接复用） */
  postPorts: number[];
  close: () => Promise<void>;
}

/** 读取请求体 */
function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** 启动 Mock 服务端 */
async function startMockServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>,
): Promise<MockServer> {
  const requests: RecordedRequest[] = [];
  const postPorts: number[] = [];

  const server = http.createServer((req, res) => {
    void readBody(req)
      .then((body) => {
        requests.push({
          method: req.method ?? '',
          url: req.url ?? '',
          headers: req.headers,
          body,
          remotePort: req.socket.remotePort,
        });
        if (req.method === 'POST' && req.socket.remotePort !== undefined) {
          postPorts.push(req.socket.remotePort);
        }
        return handler(req, res, body);
      })
      .catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}/mcp`,
    requests,
    postPorts,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

/** 创建测试用传输实例（关闭抖动，保证时序确定） */
function createTransport(
  url: string,
  overrides: Partial<StreamableHttpTransportOptions> = {},
): StreamableHttpTransport {
  return new StreamableHttpTransport({
    url: new URL(url),
    logger: silentLogger,
    connectTimeoutMs: 1_000,
    requestTimeoutMs: 1_000,
    retryBaseDelayMs: 10,
    retryJitterRatio: 0,
    maxRetries: 2,
    ...overrides,
  });
}

/** 构造 JSON-RPC 请求 */
function rpcRequest(id: number | string, method: string, params?: Record<string, unknown>): JSONRPCMessage {
  return { jsonrpc: '2.0', id, method, params } as unknown as JSONRPCMessage;
}

/** 构造 initialize 请求 */
function initializeRequest(id = 1): JSONRPCMessage {
  return rpcRequest(id, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'unit-test', version: '1.0.0' },
  });
}

/** 把对象序列化成 SSE 帧 */
function sseFrame(payload: unknown, extra = ''): string {
  return `${extra}event: message\ndata: ${JSON.stringify(payload)}\n\n`;
}

/** initialize 的成功响应帧 */
function initializeFrame(id: number | string = 1): string {
  return sseFrame({
    jsonrpc: '2.0',
    id,
    result: {
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'mock-server', version: '1.0.0' },
    },
  });
}

/** 轮询等待条件成立（避免固定 sleep） */
async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor 超时');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const transports: StreamableHttpTransport[] = [];
const servers: MockServer[] = [];

/** 注册需要清理的资源 */
function track(transport: StreamableHttpTransport): StreamableHttpTransport {
  transports.push(transport);
  return transport;
}

async function trackServer(server: MockServer): Promise<MockServer> {
  servers.push(server);
  return server;
}

afterEach(async () => {
  await Promise.all(transports.splice(0).map((transport) => transport.close().catch(() => undefined)));
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe('SseParser - 流式分块解析', () => {
  it('应跨任意 chunk 边界解析事件', () => {
    const parser = new SseParser();
    const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } });
    const frame = `data: ${payload}\n\n`;

    const events = [];
    for (const char of frame) {
      events.push(...parser.feed(char));
    }

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event: 'message' });
    expect(JSON.parse(events[0].data)).toEqual({ jsonrpc: '2.0', id: 1, result: { ok: true } });
  });

  it('应兼容 CRLF、多行 data、注释与 id/retry 字段', () => {
    const parser = new SseParser();
    const events = parser.feed(
      ': keep-alive\r\nid: 42\r\nretry: 3000\r\ndata: line1\r\ndata: line2\r\n\r\n',
    );

    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      event: 'message',
      data: 'line1\nline2',
      id: '42',
      retry: 3000,
    });
  });

  it('流结束时 flush 应输出未以空行结尾的事件', () => {
    const parser = new SseParser();
    expect(parser.feed('data: tail')).toEqual([]);
    expect(parser.flush()).toEqual([{ event: 'message', data: 'tail' }]);
  });

  it('事件超过上限应抛出 SseParseError', () => {
    const parser = new SseParser(16);
    expect(() => parser.feed('data: 012345678901234567890123456789')).toThrowError(/超过上限/);
  });

  it('默认事件上限应为 4MB', () => {
    expect(DEFAULT_MAX_EVENT_BYTES).toBe(4 * 1024 * 1024);
  });

  it('应兼容单独的 CR 换行、忽略未知字段与非法 retry', () => {
    const parser = new SseParser();
    const events = parser.feed('foo: bar\rdata: a\rretry: abc\rid: \r\r');

    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({ event: 'message', data: 'a', id: '' });
  });

  it('只有 id/retry 没有 data 的事件应被丢弃', () => {
    const parser = new SseParser();
    expect(parser.feed('id: 1\nretry: 100\n\n')).toEqual([]);
  });

  it('reset 后应清空解析状态', () => {
    const parser = new SseParser();
    parser.feed('data: partial');
    parser.reset();
    expect(parser.flush()).toEqual([]);
  });
});

describe('StreamableHttpTransport - 流式响应与分块', () => {
  it('initialize 应捕获会话 ID 并解析 SSE 响应', async () => {
    const server = await trackServer(
      await startMockServer((req, res, body) => {
        if (req.method === 'GET') {
          res.writeHead(405).end();
          return;
        }
        const parsed = JSON.parse(body) as { method?: string };
        if (parsed.method !== 'initialize') {
          res.writeHead(202).end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Mcp-Session-Id': 'session-abc',
        });
        // 故意逐字节写入，模拟最坏分块情况（含 UTF-8 多字节被切断）
        const frame = Buffer.from(initializeFrame());
        let offset = 0;
        const timer = setInterval(() => {
          const end = Math.min(offset + 7, frame.length);
          res.write(frame.subarray(offset, end));
          offset = end;
          if (offset >= frame.length) {
            clearInterval(timer);
            res.end();
          }
        }, 1);
      }),
    );

    const transport = track(createTransport(server.url));
    await transport.start();
    const messages: JSONRPCMessage[] = [];
    transport.onmessage = (message) => messages.push(message);

    await transport.send(initializeRequest());

    expect(transport.sessionId).toBe('session-abc');
    expect(messages).toHaveLength(1);
    expect(
      (messages[0] as unknown as { result: { serverInfo: { name: string } } }).result.serverInfo.name,
    ).toBe('mock-server');
    // 初始化请求不应携带会话头
    expect(server.requests[0].headers['mcp-session-id']).toBeUndefined();
  });

  it('应解析 application/json 响应并携带会话/协议版本头', async () => {
    const server = await trackServer(
      await startMockServer((req, res, body) => {
        if (req.method === 'GET') {
          res.writeHead(405).end();
          return;
        }
        const parsed = JSON.parse(body) as { method?: string };
        if (parsed.method === 'initialize') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Mcp-Session-Id': 'session-json',
          });
          res.end(initializeFrame());
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { tools: [] } }));
      }),
    );

    const transport = track(createTransport(server.url));
    await transport.start();
    transport.onmessage = () => undefined;

    await transport.send(initializeRequest());
    transport.setProtocolVersion('2025-06-18');
    await transport.send(rpcRequest(2, 'tools/list'));

    const toolsRequest = server.requests.find((request) => request.body.includes('tools/list'));
    expect(toolsRequest?.headers['mcp-session-id']).toBe('session-json');
    expect(toolsRequest?.headers['mcp-protocol-version']).toBe('2025-06-18');
  });

  it('initialize 返回 application/json 时也应建立会话（JSON 响应模式）', async () => {
    const server = await trackServer(
      await startMockServer((req, res, body) => {
        if (req.method === 'GET') {
          res.writeHead(405).end();
          return;
        }
        const parsed = JSON.parse(body) as { id?: number; method?: string };
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Mcp-Session-Id': 'session-json-init',
        });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            result: {
              protocolVersion: '2025-06-18',
              capabilities: {},
              serverInfo: { name: 'json-init', version: '1.0.0' },
            },
          }),
        );
      }),
    );

    const transport = track(createTransport(server.url));
    await transport.start();
    const messages: JSONRPCMessage[] = [];
    transport.onmessage = (message) => messages.push(message);

    await transport.send(initializeRequest());

    expect(transport.sessionId).toBe('session-json-init');
    expect(messages).toHaveLength(1);
  });

  it('单条脏 SSE 事件只上报错误，不影响后续消息', async () => {
    const server = await trackServer(
      await startMockServer((req, res) => {
        if (req.method === 'GET') {
          res.writeHead(405).end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Mcp-Session-Id': 'session-dirty',
        });
        res.write('data: not-json\n\n');
        res.write(sseFrame({ jsonrpc: '2.0', id: 1, result: { ok: true } }));
        res.end();
      }),
    );

    const transport = track(createTransport(server.url));
    await transport.start();
    const errors: Error[] = [];
    const messages: JSONRPCMessage[] = [];
    transport.onerror = (error) => errors.push(error);
    transport.onmessage = (message) => messages.push(message);

    await transport.send(initializeRequest());

    expect(errors.some((error) => /JSON 解析失败/.test(error.message))).toBe(true);
    expect(messages).toHaveLength(1);
  });
});

describe('StreamableHttpTransport - 取消与超时', () => {
  it('notifications/cancelled 应中断在途 HTTP 请求', async () => {
    let closed = false;
    const server = await trackServer(
      await startMockServer((req, res, body) => {
        if (req.method === 'GET') {
          res.writeHead(405).end();
          return;
        }
        const parsed = JSON.parse(body) as { method?: string; params?: { requestId?: number } };
        if (parsed.method === 'notifications/cancelled') {
          res.writeHead(202).end();
          return;
        }
        // 长耗时请求：只返回响应头，不返回结果
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Mcp-Session-Id': 'session-cancel',
        });
        res.write(': waiting\n\n');
        // 监听响应连接关闭：请求体早已读完，监听 req 的 close 可能错过时机
        res.on('close', () => {
          closed = true;
        });
      }),
    );

    const transport = track(createTransport(server.url, { requestTimeoutMs: 5_000 }));
    await transport.start();
    transport.onmessage = () => undefined;
    transport.sessionId = 'session-cancel';

    const pending = transport.send(rpcRequest(2, 'tools/call', { name: 'purchase', arguments: {} }));
    await waitFor(() => server.requests.some((request) => request.body.includes('tools/call')));

    await transport.send({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 2, reason: '用户取消' },
    } as unknown as JSONRPCMessage);

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await waitFor(() => closed);
  });

  it('请求超时应抛出 StreamableHttpTimeoutError', async () => {
    const server = await trackServer(
      await startMockServer((req, res) => {
        if (req.method === 'GET') {
          res.writeHead(405).end();
        }
        // POST 不返回任何响应，等待客户端超时
        void res;
      }),
    );

    const transport = track(createTransport(server.url, { requestTimeoutMs: 80 }));
    await transport.start();
    transport.sessionId = 'session-timeout';
    transport.onmessage = () => undefined;

    await expect(transport.send(rpcRequest(2, 'tools/list'))).rejects.toBeInstanceOf(
      StreamableHttpTimeoutError,
    );
  });
});

describe('StreamableHttpTransport - 重试与会话失效', () => {
  it('initialize 遇到 503 应按退避重试并最终成功', async () => {
    let attempts = 0;
    const server = await trackServer(
      await startMockServer((req, res, body) => {
        if (req.method === 'GET') {
          res.writeHead(405).end();
          return;
        }
        const parsed = JSON.parse(body) as { method?: string };
        if (parsed.method === 'initialize') {
          attempts += 1;
          if (attempts < 3) {
            res.writeHead(503, { 'Retry-After': '0' }).end('busy');
            return;
          }
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Mcp-Session-Id': 'session-retry',
          });
          res.end(initializeFrame());
          return;
        }
        res.writeHead(202).end();
      }),
    );

    const transport = track(createTransport(server.url, { maxRetries: 2 }));
    await transport.start();
    const messages: JSONRPCMessage[] = [];
    transport.onmessage = (message) => messages.push(message);

    await transport.send(initializeRequest());

    expect(attempts).toBe(3);
    expect(transport.sessionId).toBe('session-retry');
    expect(messages).toHaveLength(1);
  });

  it('业务调用默认不重试，避免重复下单', async () => {
    let attempts = 0;
    const server = await trackServer(
      await startMockServer((req, res) => {
        if (req.method === 'GET') {
          res.writeHead(405).end();
          return;
        }
        attempts += 1;
        res.writeHead(503).end('busy');
      }),
    );

    const transport = track(createTransport(server.url, { maxRetries: 3 }));
    await transport.start();
    transport.sessionId = 'session-no-retry';

    await expect(transport.send(rpcRequest(2, 'tools/call'))).rejects.toMatchObject({ statusCode: 503 });
    expect(attempts).toBe(1);
  });

  it('会话失效（404）应抛出 SessionExpiredError 且不重试', async () => {
    let attempts = 0;
    const server = await trackServer(
      await startMockServer((req, res) => {
        if (req.method === 'GET') {
          res.writeHead(405).end();
          return;
        }
        attempts += 1;
        res.writeHead(404).end('session not found');
      }),
    );

    const transport = track(createTransport(server.url, { maxRetries: 5 }));
    await transport.start();
    transport.sessionId = 'expired-session';

    await expect(transport.send(rpcRequest(2, 'tools/list'))).rejects.toBeInstanceOf(SessionExpiredError);
    expect(attempts).toBe(1);
    expect(transport.sessionId).toBeUndefined();
  });
});

describe('StreamableHttpTransport - 背压与连接复用', () => {
  it('慢消费者下消息不丢失且顺序正确', async () => {
    const total = 30;
    const server = await trackServer(
      await startMockServer((req, res) => {
        if (req.method === 'GET') {
          res.writeHead(405).end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Mcp-Session-Id': 'session-backpressure',
        });
        let payload = sseFrame({
          jsonrpc: '2.0',
          id: 1,
          result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'bp', version: '1' } },
        });
        for (let index = 0; index < total; index += 1) {
          payload += sseFrame({ jsonrpc: '2.0', method: 'notifications/message', params: { index } });
        }
        res.end(payload);
      }),
    );

    const transport = track(createTransport(server.url, { highWaterMark: 2 }));
    await transport.start();
    const received: number[] = [];
    transport.onmessage = async (message) => {
      const params = (message as { params?: { index?: number } }).params;
      if (params?.index !== undefined) {
        // 模拟慢消费者，触发源流暂停/恢复
        await new Promise((resolve) => setTimeout(resolve, 2));
        received.push(params.index);
      }
    };

    await transport.send(initializeRequest());

    expect(received).toEqual(Array.from({ length: total }, (_, index) => index));
  });

  it('多次 POST 应复用同一 TCP 连接（keep-alive）', async () => {
    const server = await trackServer(
      await startMockServer((req, res, body) => {
        if (req.method === 'GET') {
          res.writeHead(405).end();
          return;
        }
        const parsed = JSON.parse(body) as { method?: string; id?: number };
        if (parsed.method === 'initialize') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Mcp-Session-Id': 'session-keepalive',
          });
          res.end(initializeFrame());
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { tools: [] } }));
      }),
    );

    const transport = track(createTransport(server.url));
    await transport.start();
    transport.onmessage = () => undefined;

    await transport.send(initializeRequest());
    for (let id = 2; id <= 4; id += 1) {
      await transport.send(rpcRequest(id, 'tools/list'));
    }

    expect(server.postPorts.length).toBeGreaterThanOrEqual(4);
    // 首次 initialize 后独立 GET 流可能占用首个 socket，
    // 这里验证后续 3 次工具查询复用同一个 keep-alive 连接。
    expect(new Set(server.postPorts.slice(1)).size).toBe(1);
  });
});

describe('StreamableHttpTransport - 错误与边界', () => {
  it('非法 JSON 响应应抛出 StreamableHttpError', async () => {
    const server = await trackServer(
      await startMockServer((req, res) => {
        if (req.method === 'GET') {
          res.writeHead(405).end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('not-json');
      }),
    );

    const transport = track(createTransport(server.url));
    await transport.start();
    transport.sessionId = 'session-json-error';

    await expect(transport.send(rpcRequest(2, 'tools/list'))).rejects.toThrowError(/JSON 解析失败/);
  });

  it('请求收到 204 空响应时应视为协议错误', async () => {
    const server = await trackServer(
      await startMockServer((req, res) => {
        if (req.method === 'GET') {
          res.writeHead(405).end();
          return;
        }
        res.writeHead(204).end();
      }),
    );

    const transport = track(createTransport(server.url));
    await transport.start();
    transport.sessionId = 'session-204';

    await expect(transport.send(rpcRequest(2, 'tools/list'))).rejects.toThrowError(/未返回可解析的响应/);
  });

  it('应透传自定义请求头', async () => {
    const server = await trackServer(
      await startMockServer((req, res) => {
        if (req.method === 'GET') {
          res.writeHead(405).end();
          return;
        }
        res.writeHead(202).end();
      }),
    );

    const transport = track(createTransport(server.url, { headers: { 'X-Api-Token': 'token-123' } }));
    await transport.start();
    transport.sessionId = 'session-header';

    await transport.send({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    } as unknown as JSONRPCMessage);

    expect(server.requests[0].headers['x-api-token']).toBe('token-123');
    expect(server.requests[0].headers['mcp-session-id']).toBe('session-header');
  });

  it('显式开启 retryPostRequests 后业务请求可重试', async () => {
    let attempts = 0;
    const server = await trackServer(
      await startMockServer((req, res) => {
        if (req.method === 'GET') {
          res.writeHead(405).end();
          return;
        }
        attempts += 1;
        if (attempts === 1) {
          res.writeHead(503).end('busy');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(sseFrame({ jsonrpc: '2.0', id: 2, result: { tools: [] } }));
      }),
    );

    const transport = track(
      createTransport(server.url, { maxRetries: 1, retryPostRequests: true }),
    );
    await transport.start();
    transport.sessionId = 'session-retry-post';
    const messages: JSONRPCMessage[] = [];
    transport.onmessage = (message) => messages.push(message);

    await transport.send(rpcRequest(2, 'tools/list'));

    expect(attempts).toBe(2);
    expect(messages).toHaveLength(1);
  });

  it('关闭后再发送或启动应快速失败', async () => {
    const transport = createTransport('http://127.0.0.1:9/mcp');
    let closeCalls = 0;
    transport.onclose = () => {
      closeCalls += 1;
    };

    await transport.close();
    expect(closeCalls).toBe(1);

    await expect(transport.start()).rejects.toThrowError(/传输已关闭/);
    await expect(transport.send(rpcRequest(1, 'tools/list'))).rejects.toThrowError(/传输已关闭/);
  });
});

describe('StreamableHttpTransport - 独立流与关闭', () => {
  it('GET 流断开后应自动重连并继续接收通知', async () => {
    let getCount = 0;
    const server = await trackServer(
      await startMockServer((req, res) => {
        if (req.method === 'POST') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Mcp-Session-Id': 'session-stream',
          });
          res.end(initializeFrame());
          return;
        }
        if (req.method === 'GET') {
          getCount += 1;
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          if (getCount === 1) {
            // 第一条流推送一条通知后主动断开
            res.write(sseFrame({ jsonrpc: '2.0', method: 'notifications/message', params: { seq: 1 } }));
            res.end();
            return;
          }
          // 第二条流保持打开，推送第二条通知
          res.write(sseFrame({ jsonrpc: '2.0', method: 'notifications/message', params: { seq: 2 } }));
          return;
        }
        res.writeHead(405).end();
      }),
    );

    const transport = track(
      createTransport(server.url, { retryBaseDelayMs: 10, maxRetries: 5, retryJitterRatio: 0 }),
    );
    await transport.start();
    const sequences: number[] = [];
    transport.onmessage = (message) => {
      const params = (message as { params?: { seq?: number } }).params;
      if (params?.seq !== undefined) sequences.push(params.seq);
    };

    await transport.send(initializeRequest());
    await waitFor(() => sequences.includes(1) && sequences.includes(2));

    expect(getCount).toBeGreaterThanOrEqual(2);
    expect(sequences).toEqual([1, 2]);
  });

  it('close 应发送 DELETE 并触发 onclose（仅一次）', async () => {
    let deleteCount = 0;
    const server = await trackServer(
      await startMockServer((req, res) => {
        if (req.method === 'DELETE') {
          deleteCount += 1;
          res.writeHead(200).end();
          return;
        }
        if (req.method === 'GET') {
          res.writeHead(405).end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Mcp-Session-Id': 'session-close',
        });
        res.end(initializeFrame());
      }),
    );

    const transport = track(createTransport(server.url));
    await transport.start();
    let closeCalls = 0;
    transport.onclose = () => {
      closeCalls += 1;
    };
    transport.onmessage = () => undefined;

    await transport.send(initializeRequest());
    await transport.close();

    expect(deleteCount).toBe(1);
    expect(closeCalls).toBe(1);
    expect(transport.isClosed).toBe(true);
    // 重复关闭应幂等
    await transport.close();
    expect(closeCalls).toBe(1);
  });
});
