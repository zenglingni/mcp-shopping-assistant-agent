/**
 * MCP 客户端连接封装（Streamable HTTP 版）。
 *
 * 职责：把协议层（SDK Client）与传输层（自研 StreamableHttpTransport）组装起来，
 * 向上只暴露 listTools / callTool / close 三个能力，便于 Agent 层与测试替换。
 *
 * 分层设计：
 * - 传输层：`streamable-http-transport.ts` 负责 HTTP、SSE、分块、会话头、
 *   连接复用、背压、取消、超时与重试；
 * - 协议层：SDK Client 负责 initialize 握手、JSON-RPC 请求/响应匹配、
 *   通知与取消语义；
 * - 本文件：只做参数校验、错误包装与返回值裁剪，不掺入协议细节。
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { McpToolDefinition } from '../types.js';
import { silentLogger, type Logger } from '../logger.js';
import {
  StreamableHttpTransport,
  type StreamableHttpTransportOptions,
} from './streamable-http-transport.js';

/** 单次调用可覆盖的超时与取消参数 */
export interface CallOptions {
  /** 取消信号：触发后 SDK 会发送 notifications/cancelled 并中断 HTTP 请求 */
  signal?: AbortSignal;
  /** 单次请求超时（毫秒）；不传则使用传输层默认值 */
  timeoutMs?: number;
}

/** 与 MCP 服务端的连接抽象 */
export interface McpConnection {
  /** 服务地址（便于日志与断言） */
  readonly serverUrl: string;
  /** 服务端分配的会话 ID（initialize 响应头） */
  readonly sessionId?: string;
  /** 获取工具列表 */
  listTools(options?: CallOptions): Promise<McpToolDefinition[]>;
  /** 调用工具 */
  callTool(name: string, args: Record<string, unknown>, options?: CallOptions): Promise<unknown>;
  /** 关闭连接（会尽力发送 DELETE 结束会话） */
  close(): Promise<void>;
}

/** 连接参数 */
export interface ConnectOptions {
  /** 客户端名称 */
  name?: string;
  /** 客户端版本 */
  version?: string;
  /** 日志器 */
  logger?: Logger;
  /** 传输层配置（超时、重试、连接池、背压等） */
  transport?: Omit<StreamableHttpTransportOptions, 'url' | 'logger'>;
}

/**
 * 把连接层参数转换为 SDK 的 RequestOptions。
 *
 * 注意：SDK 默认单次请求超时为 60s；这里仅在调用方显式传入时覆盖，
 * 避免与传输层超时互相干扰。
 *
 * @param options 单次调用参数
 */
function toRequestOptions(options?: CallOptions): RequestOptions | undefined {
  if (!options) return undefined;
  const requestOptions: RequestOptions = {};
  if (options.signal) requestOptions.signal = options.signal;
  if (options.timeoutMs !== undefined) requestOptions.timeout = options.timeoutMs;
  return requestOptions;
}

/**
 * 连接到 MCP Streamable HTTP 服务端。
 *
 * @param serverUrl 服务端 MCP 端点，例如 http://localhost:8083/mcp
 * @param options 连接配置
 * @throws {Error} 地址非法或连接失败（错误信息包含地址与底层原因）
 */
export async function connectMcpServer(serverUrl: string, options: ConnectOptions = {}): Promise<McpConnection> {
  const { name = 'mcp-shopping-assistant-client', version = '1.0.0', logger = silentLogger } = options;

  // 提前校验 URL，避免底层抛出难以理解的 "Invalid URL"
  let url: URL;
  try {
    url = new URL(serverUrl);
  } catch {
    throw new Error(`MCP 服务地址非法: ${serverUrl}（示例: http://localhost:8083/mcp）`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`MCP 服务地址协议不支持: ${url.protocol}（仅支持 http/https）`);
  }

  const client = new Client({ name, version });
  const transport = new StreamableHttpTransport({
    ...options.transport,
    url,
    logger,
  });

  // 传输关闭时打印诊断日志（正常 close 时不重复输出）
  transport.onclose = () => logger.debug(`MCP 传输通道已关闭: ${serverUrl}`);

  try {
    await client.connect(transport);
    logger.info(`已连接 MCP 服务: ${serverUrl}`);
  } catch (error) {
    // 连接失败必须释放底层连接池，避免句柄泄漏
    await transport.close().catch(() => undefined);
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`连接 MCP 服务失败: ${serverUrl}（请确认服务端已启动）: ${message}`);
  }

  return {
    serverUrl,

    get sessionId(): string | undefined {
      return transport.sessionId;
    },

    async listTools(callOptions?: CallOptions): Promise<McpToolDefinition[]> {
      const response = await client.listTools(undefined, toRequestOptions(callOptions));
      // SDK 的 inputSchema 类型为 JSON Schema 对象，这里统一收敛为普通 Record
      return (response.tools ?? []).map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: (tool.inputSchema ?? { type: 'object', properties: {} }) as Record<string, unknown>,
      }));
    },

    async callTool(
      toolName: string,
      args: Record<string, unknown>,
      callOptions?: CallOptions,
    ): Promise<unknown> {
      // SDK 要求 arguments 为对象；无参工具传空对象即可
      return client.callTool({ name: toolName, arguments: args }, undefined, toRequestOptions(callOptions));
    },

    async close(): Promise<void> {
      await client.close();
      logger.info(`已断开 MCP 服务: ${serverUrl}`);
    },
  };
}
