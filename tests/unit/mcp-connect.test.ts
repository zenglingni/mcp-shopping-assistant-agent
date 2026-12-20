/**
 * 单元测试：MCP 连接封装（connect.ts）。
 *
 * 通过最小 Mock MCP 服务端验证：
 * - 正常握手、工具列表裁剪、工具调用；
 * - CallOptions（超时/取消信号）透传；
 * - 非法 URL、非法协议、服务不可达等错误分支；
 * - close 清理与 sessionId 暴露。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { connectMcpServer, type McpConnection } from '../../mcp-shopping-assistant-client/src/mcp/connect.js';
import { silentLogger } from '../../mcp-shopping-assistant-client/src/logger.js';

/** 已建立的连接（测试结束统一关闭） */
const connections: McpConnection[] = [];

/** Mock MCP 服务端 */
interface MockMcpServer {
  url: string;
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

/** 构造 SSE 帧 */
function sse(payload: unknown): string {
  return `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
}

/** 启动最小 MCP 服务端（只实现测试需要的 JSON-RPC 方法） */
async function startMcpServer(): Promise<MockMcpServer> {
  const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    void readBody(req).then((body) => {
      if (req.method === 'GET') {
        // 明确声明不支持独立 SSE 流，走降级分支
        res.writeHead(405).end();
        return;
      }
      if (req.method === 'DELETE') {
        res.writeHead(200).end();
        return;
      }

      const message = JSON.parse(body) as { id?: number | string; method?: string };
      if (message.method === 'initialize') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Mcp-Session-Id': 'connect-session',
        });
        res.end(
          sse({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              protocolVersion: '2025-06-18',
              capabilities: { tools: {} },
              serverInfo: { name: 'connect-mock', version: '1.0.0' },
            },
          }),
        );
        return;
      }
      if (message.method === 'notifications/initialized') {
        res.writeHead(202).end();
        return;
      }
      if (message.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          sse({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              tools: [
                {
                  name: 'getProducts',
                  description: '获取商品',
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            },
          }),
        );
        return;
      }
      if (message.method === 'tools/call') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          sse({
            jsonrpc: '2.0',
            id: message.id,
            result: { content: [{ type: 'text', text: '[]' }] },
          }),
        );
        return;
      }
      res.writeHead(202).end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

/** 申请一个空闲端口（用于验证连接失败场景） */
async function getFreePort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.close().catch(() => undefined)));
});

describe('connectMcpServer - 正常链路', () => {
  it('应完成握手、获取工具并调用工具', async () => {
    const server = await startMcpServer();
    try {
      const connection = await connectMcpServer(server.url, { logger: silentLogger });
      connections.push(connection);

      expect(connection.serverUrl).toBe(server.url);
      expect(connection.sessionId).toBe('connect-session');

      const tools = await connection.listTools();
      expect(tools).toEqual([
        {
          name: 'getProducts',
          description: '获取商品',
          inputSchema: { type: 'object', properties: {} },
        },
      ]);

      const result = (await connection.callTool('getProducts', {})) as {
        content: Array<{ text: string }>;
      };
      expect(result.content[0].text).toBe('[]');

      // 带超时/取消信号的调用路径
      const controller = new AbortController();
      const withOptions = (await connection.callTool('getProducts', {}, {
        signal: controller.signal,
        timeoutMs: 5_000,
      })) as { content: Array<{ text: string }> };
      expect(withOptions.content[0].text).toBe('[]');

      // listTools 也支持透传 CallOptions
      await expect(connection.listTools({ timeoutMs: 5_000 })).resolves.toHaveLength(1);
    } finally {
      await server.close();
    }
  });
});

describe('connectMcpServer - 异常分支', () => {
  it('非法 URL 应抛出带示例的错误', async () => {
    await expect(connectMcpServer('not-a-url')).rejects.toThrowError(/MCP 服务地址非法/);
  });

  it('非 http/https 协议应被拒绝', async () => {
    await expect(connectMcpServer('ftp://localhost/mcp')).rejects.toThrowError(/协议不支持/);
  });

  it('服务不可达时应抛出连接失败错误并释放资源', async () => {
    const port = await getFreePort();
    await expect(
      connectMcpServer(`http://127.0.0.1:${port}/mcp`, {
        logger: silentLogger,
        transport: { maxRetries: 0, requestTimeoutMs: 500, connectTimeoutMs: 500 },
      }),
    ).rejects.toThrowError(/连接 MCP 服务失败/);
  });
});
