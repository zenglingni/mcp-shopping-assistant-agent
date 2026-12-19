/**
 * 测试夹具：DeepSeek 兼容的 Mock HTTP 服务。
 *
 * 作用：在 E2E 测试中替代真实大模型，做到：
 * 1. 完全离线、确定性、零成本；
 * 2. 真实经过 HTTP + SSE 传输，覆盖真实的流式解析路径；
 * 3. 可精确控制分片大小与延迟，用于验证"跨 chunk 半行 JSON"等边界场景；
 * 4. 记录每次请求体与请求头，便于断言协议字段（model / tools / Authorization）。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

/** Mock 工具调用定义 */
export interface MockToolCall {
  id: string;
  name: string;
  /** 参数可以是对象（自动序列化）或原始字符串（用于构造非法 JSON） */
  args: string | Record<string, unknown>;
}

/** 一轮 Mock 响应 */
export interface MockTurn {
  /** 正文内容 */
  content?: string;
  /** 推理内容（reasoning_content） */
  reasoning?: string;
  /** 工具调用列表 */
  toolCalls?: MockToolCall[];
  /** finish_reason，默认有工具调用时为 tool_calls，否则为 stop */
  finishReason?: string;
  /** 非 200 状态码（用于错误场景） */
  status?: number;
  /** 在标准事件之间插入的原始行（用于测试脏数据容错） */
  rawLines?: string[];
  /** 响应前延迟（毫秒） */
  delayMs?: number;
}

/** Mock 服务句柄 */
export interface MockDeepSeek {
  /** 可直接作为 DEEPSEEK_BASE_URL 使用 */
  baseUrl: string;
  /** 收到的请求体（JSON 反序列化后） */
  requests: Array<Record<string, unknown>>;
  /** 收到的请求头 */
  headers: Array<http.IncomingHttpHeaders>;
  /** 关闭服务 */
  close(): Promise<void>;
}

/** 简易 sleep */
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 启动 Mock DeepSeek 服务。
 *
 * @param turns 预置的响应序列，按请求顺序消费；用尽后返回默认文案
 */
export async function startMockDeepSeek(turns: MockTurn[]): Promise<MockDeepSeek> {
  const requests: Array<Record<string, unknown>> = [];
  const headers: http.IncomingHttpHeaders[] = [];
  let cursor = 0;

  const server = http.createServer((req, res) => {
    // 只实现 chat/completions
    if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }

    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', async () => {
      // 记录请求，供断言使用
      try {
        requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
      } catch {
        requests.push({ raw: Buffer.concat(chunks).toString('utf8') });
      }
      headers.push(req.headers);

      const turn = turns[cursor] ?? { content: '好的，我明白了。' };
      cursor += 1;

      if (turn.delayMs) await sleep(turn.delayMs);

      if (turn.status && turn.status !== 200) {
        res.writeHead(turn.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'mock error' } }));
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });

      /** 构造一段 usage 心跳（真实 DeepSeek 在部分版本会返回） */
      const events: string[] = [];
      const push = (payload: unknown): void => {
        events.push(`data: ${JSON.stringify(payload)}\n\n`);
      };

      push({ choices: [{ delta: { role: 'assistant', content: '' } }] });

      // 推理内容按 4 字符切片
      if (turn.reasoning) {
        for (const piece of chunkString(turn.reasoning, 4)) {
          push({ choices: [{ delta: { reasoning_content: piece } }] });
        }
      }

      // 正文按 3 字符切片，模拟逐 token 输出
      if (turn.content) {
        for (const piece of chunkString(turn.content, 3)) {
          push({ choices: [{ delta: { content: piece } }] });
        }
      }

      // 工具调用：首个分片只带 id/name，后续分片只带 arguments，验证分片合并
      (turn.toolCalls ?? []).forEach((toolCall, index) => {
        const args = typeof toolCall.args === 'string' ? toolCall.args : JSON.stringify(toolCall.args);
        push({
          choices: [
            {
              delta: {
                tool_calls: [
                  { index, id: toolCall.id, type: 'function', function: { name: toolCall.name, arguments: '' } },
                ],
              },
            },
          ],
        });
        for (const piece of chunkString(args, 5)) {
          push({ choices: [{ delta: { tool_calls: [{ index, function: { arguments: piece } }] } }] });
        }
      });

      push({
        choices: [
          {
            delta: {},
            finish_reason: turn.finishReason ?? (turn.toolCalls && turn.toolCalls.length > 0 ? 'tool_calls' : 'stop'),
          },
        ],
      });

      if (turn.rawLines) {
        for (const line of turn.rawLines) events.push(line);
      }

      events.push('data: [DONE]\n\n');

      // 关键：把完整 SSE 文本按 11 字节切片写出，强制制造"半行 JSON"场景
      const body = events.join('');
      for (const piece of chunkString(body, 11)) {
        res.write(piece);
        await sleep(1);
      }
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    headers,
    async close(): Promise<void> {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

/**
 * 按固定长度切分字符串。
 *
 * @param text 原始文本
 * @param size 每片长度
 */
export function chunkString(text: string, size: number): string[] {
  const pieces: string[] = [];
  for (let index = 0; index < text.length; index += size) {
    pieces.push(text.slice(index, index + size));
  }
  return pieces;
}
