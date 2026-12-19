/**
 * MCP 客户端连接封装。
 *
 * 职责：把 @modelcontextprotocol/sdk 的连接细节收敛到一处，向上只暴露
 * listTools / callTool / close 三个能力，便于 Agent 层与测试替换。
 *
 * 设计要点：
 * - 使用 SSE 传输连接本项目的 MCP 服务端；
 * - 对 SDK 返回值做结构裁剪，屏蔽 SDK 内部字段变化对上层的影响；
 * - 连接失败时抛出带上下文的中文错误，方便定位是服务未启动还是网络问题。
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import type { McpToolDefinition } from '../types.js';
import { silentLogger, type Logger } from '../logger.js';

/** 与 MCP 服务端的连接抽象 */
export interface McpConnection {
  /** 服务地址（便于日志与断言） */
  readonly serverUrl: string;
  /** 获取工具列表 */
  listTools(): Promise<McpToolDefinition[]>;
  /** 调用工具 */
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
  /** 关闭连接 */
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
}

/**
 * 连接到 MCP SSE 服务端。
 *
 * @param serverUrl 服务端 SSE 地址，例如 http://localhost:8083/sse
 * @param options 连接配置
 * @throws {Error} 地址非法或连接失败
 */
export async function connectMcpServer(serverUrl: string, options: ConnectOptions = {}): Promise<McpConnection> {
  const { name = 'mcp-shopping-assistant-client', version = '1.0.0', logger = silentLogger } = options;

  // 提前校验 URL，避免 SDK 抛出难以理解的 "Invalid URL"
  let url: URL;
  try {
    url = new URL(serverUrl);
  } catch {
    throw new Error(`MCP 服务地址非法: ${serverUrl}（示例: http://localhost:8083/sse）`);
  }

  const client = new Client({ name, version });
  const transport = new SSEClientTransport(url);

  try {
    await client.connect(transport);
    logger.info(`已连接 MCP 服务: ${serverUrl}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`连接 MCP 服务失败: ${serverUrl}（请确认服务端已启动）: ${message}`);
  }

  return {
    serverUrl,

    async listTools(): Promise<McpToolDefinition[]> {
      const response = await client.listTools();
      // SDK 的 inputSchema 类型为 JSON Schema 对象，这里统一收敛为普通 Record
      return (response.tools ?? []).map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: (tool.inputSchema ?? { type: 'object', properties: {} }) as Record<string, unknown>,
      }));
    },

    async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
      // SDK 要求 arguments 为对象；无参工具传空对象即可
      return client.callTool({ name, arguments: args });
    },

    async close(): Promise<void> {
      await client.close();
      logger.info(`已断开 MCP 服务: ${serverUrl}`);
    },
  };
}
