/**
 * 单元测试：客户端工具函数。
 *
 * 覆盖：
 * - formatToolResult：JSON 字符串 / 普通文本 / MCP content 结构 / undefined / 循环引用；
 * - toOpenAiTools：非法工具名过滤与默认 Schema 补全；
 * - parseToolArguments：空值、合法 JSON、非法 JSON、非对象 JSON；
 * - isValidToolName：命名规范（含路径穿越、命令注入等恶意输入）。
 */
import { describe, expect, it } from 'vitest';
import {
  extractToolResultError,
  formatToolResult,
  isValidToolName,
  parseToolArguments,
  toOpenAiTools,
} from '../../mcp-shopping-assistant-client/src/utils.js';

describe('formatToolResult', () => {
  it('JSON 字符串应被解析并美化', () => {
    const result = formatToolResult('{"a":1}');
    expect(result).toBe('{\n  "a": 1\n}');
  });

  it('普通文本应原样返回', () => {
    expect(formatToolResult('hello world')).toBe('hello world');
  });

  it('应提取 MCP content 中的 text 并美化', () => {
    const result = formatToolResult({
      content: [
        { type: 'text', text: '{"price":299}' },
        { type: 'text', text: 'not-json' },
        { type: 'image', data: 'xxx' },
      ],
    });
    expect(result).toBe('{\n  "price": 299\n}\nnot-json');
  });

  it('content 中没有 text 块时应整体美化', () => {
    const payload = { content: [{ type: 'image', data: 'base64' }] };
    expect(formatToolResult(payload)).toBe(JSON.stringify(payload, null, 2));
  });

  it('undefined 应返回空对象字符串', () => {
    expect(formatToolResult(undefined)).toBe('{}');
  });

  it('数字应返回其 JSON 形式', () => {
    expect(formatToolResult(42)).toBe('42');
  });

  it('循环引用应降级为字符串而不是抛异常', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => formatToolResult(circular)).not.toThrow();
    expect(typeof formatToolResult(circular)).toBe('string');
  });

  it('函数值（JSON.stringify 返回 undefined）应兜底为字符串', () => {
    expect(formatToolResult(() => 1)).toBe('() => 1');
  });
});

describe('toOpenAiTools', () => {
  it('应把 MCP 工具转换为 OpenAI 工具结构', () => {
    const tools = toOpenAiTools([
      {
        name: 'getProducts',
        description: '获取商品',
        inputSchema: { type: 'object', properties: {} },
      },
    ]);

    expect(tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'getProducts',
          description: '获取商品',
          parameters: { type: 'object', properties: {} },
        },
      },
    ]);
  });

  it('应过滤非法工具名，并补全缺省字段', () => {
    const tools = toOpenAiTools([
      { name: 'valid_tool' },
      { name: '../etc/passwd' },
      { name: '1invalid' },
      { name: '' },
    ]);

    expect(tools).toHaveLength(1);
    expect(tools[0].function.name).toBe('valid_tool');
    expect(tools[0].function.description).toBe('');
    expect(tools[0].function.parameters).toEqual({ type: 'object', properties: {} });
  });
});

describe('parseToolArguments', () => {
  it('undefined / null / 空串应解析为空对象（无参工具）', () => {
    expect(parseToolArguments(undefined)).toEqual({ ok: true, value: {} });
    expect(parseToolArguments(null)).toEqual({ ok: true, value: {} });
    expect(parseToolArguments('   ')).toEqual({ ok: true, value: {} });
  });

  it('合法 JSON 对象应解析成功', () => {
    expect(parseToolArguments('{"productId":1,"quantity":2}')).toEqual({
      ok: true,
      value: { productId: 1, quantity: 2 },
    });
  });

  it('非法 JSON 应返回结构化错误而不是抛异常', () => {
    const result = parseToolArguments('{"productId":');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('不是合法 JSON');
  });

  it('JSON 数组等非对象应被拒绝', () => {
    const result = parseToolArguments('[1,2]');
    expect(result).toEqual({ ok: false, error: '工具参数必须是 JSON 对象' });
  });
});

describe('extractToolResultError - MCP 业务错误识别', () => {
  it('isError: true 时应提取可读错误文案', () => {
    const error = extractToolResultError({
      isError: true,
      content: [{ type: 'text', text: '{"error":"商品 商品A 库存不足"}' }],
    });
    expect(error).toContain('库存不足');
  });

  it('isError: true 但内容为空时应返回默认文案', () => {
    expect(extractToolResultError({ isError: true, content: [] })).toBe('工具执行失败');
  });

  it('非错误结果 / 非对象应返回 null', () => {
    expect(extractToolResultError({ content: [{ type: 'text', text: 'ok' }] })).toBeNull();
    expect(extractToolResultError(null)).toBeNull();
    expect(extractToolResultError('text')).toBeNull();
  });
});

describe('isValidToolName', () => {
  it('合法名称应通过', () => {
    expect(isValidToolName('getProducts')).toBe(true);
    expect(isValidToolName('a')).toBe(true);
    expect(isValidToolName('tool_1')).toBe(true);
  });

  it('非法名称应被拒绝（含安全攻击载荷）', () => {
    expect(isValidToolName('')).toBe(false);
    expect(isValidToolName('1abc')).toBe(false);
    expect(isValidToolName('a-b')).toBe(false);
    expect(isValidToolName('../etc/passwd')).toBe(false);
    expect(isValidToolName('purchase; rm -rf /')).toBe(false);
    expect(isValidToolName('a'.repeat(65))).toBe(false);
    expect(isValidToolName(undefined)).toBe(false);
    expect(isValidToolName(123)).toBe(false);
  });
});
