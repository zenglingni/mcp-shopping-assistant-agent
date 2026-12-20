/**
 * 客户端配置。
 *
 * 本次改造的核心目标之一：把原先硬编码在 const.ts 中的火山方舟（ARK）端点
 * 替换为 DeepSeek 官方 API，并全部改为环境变量驱动：
 *   DEEPSEEK_API_KEY  → llm.apiKey
 *   DEEPSEEK_BASE_URL → llm.baseUrl（默认 https://api.deepseek.com）
 *   DEEPSEEK_MODEL    → llm.model（默认 deepseek-chat）
 *
 * 修复的历史问题：
 * 1. 原 config.ts 定义了 openai/groq/anthropic 等字段但代码里从未使用，造成配置误导；
 * 2. 原实现没有任何校验，缺少 API Key 时直到请求阶段才报 401；
 * 3. 端口/数值参数未做合法性与范围校验。
 */
import 'dotenv/config';
import { parseLogLevel, type LogLevel } from './logger.js';
import type { StreamableHttpTransportOptions } from './mcp/streamable-http-transport.js';

/** LLM 配置 */
export interface LlmConfig {
  /** API Key（Bearer 认证） */
  apiKey: string;
  /** API 基础地址，自动兼容带/不带 /v1 后缀 */
  baseUrl: string;
  /** 模型名称 */
  model: string;
  /** 单次响应最大 token 数 */
  maxTokens: number;
  /** 采样温度 */
  temperature: number;
  /** 单次请求超时（毫秒） */
  timeoutMs: number;
}

/** 应用配置 */
export interface AppConfig {
  mcp: {
    /** MCP Streamable HTTP 服务地址 */
    serverUrl: string;
    /** 单次 MCP 请求超时（毫秒） */
    requestTimeoutMs: number;
    /** TCP 建连超时（毫秒） */
    connectTimeoutMs: number;
    /** 最大重试次数（initialize / GET 流） */
    maxRetries: number;
    /** 重试基础退避（毫秒） */
    retryBaseDelayMs: number;
    /** 单个 SSE 事件最大字节数 */
    maxEventBytes: number;
    /** 背压队列高水位 */
    highWaterMark: number;
    /** keep-alive 连接池最大连接数 */
    keepAliveMaxSockets: number;
  };
  llm: LlmConfig;
  web: {
    /** Web 客户端监听端口 */
    port: number;
  };
  logLevel: LogLevel;
}

/** DeepSeek 官方默认地址 */
export const DEFAULT_DEEPSEEK_BASE_URL = 'https://api.deepseek.com';

/** 默认模型 */
export const DEFAULT_DEEPSEEK_MODEL = 'deepseek-chat';

/** 默认 MCP 服务地址（Streamable HTTP 单端点） */
export const DEFAULT_MCP_SERVER_URL = 'http://localhost:8083/mcp';

/** 默认 MCP 请求超时：60 秒（与 SDK 默认值一致） */
export const DEFAULT_MCP_REQUEST_TIMEOUT_MS = 60_000;

/** 默认 MCP 建连超时：10 秒 */
export const DEFAULT_MCP_CONNECT_TIMEOUT_MS = 10_000;

/** 默认 MCP 最大重试次数 */
export const DEFAULT_MCP_MAX_RETRIES = 2;

/** 默认 MCP 重试基础退避：500ms */
export const DEFAULT_MCP_RETRY_BASE_DELAY_MS = 500;

/** 默认单个 SSE 事件上限：4MB */
export const DEFAULT_MCP_MAX_EVENT_BYTES = 4 * 1024 * 1024;

/** 默认背压队列高水位 */
export const DEFAULT_MCP_HIGH_WATER_MARK = 256;

/** 默认连接池最大连接数 */
export const DEFAULT_MCP_KEEP_ALIVE_MAX_SOCKETS = 8;

/** 默认 Web 端口 */
export const DEFAULT_WEB_PORT = 3000;

/**
 * 解析正整数配置。
 *
 * @param raw 原始值
 * @param fallback 回退值
 * @param min 最小值（含）
 * @param max 最大值（含）
 */
export function parsePositiveInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) return fallback;
  return value;
}

/**
 * 解析浮点配置（用于 temperature）。
 *
 * @param raw 原始值
 * @param fallback 回退值
 * @param min 最小值（含）
 * @param max 最大值（含）
 */
export function parseFloatInRange(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) return fallback;
  return value;
}

/**
 * 规范化 API 基础地址。
 *
 * 规则：去掉首尾空白与结尾斜杠；未带协议时补 https://；
 * 结果统一不带结尾斜杠（拼接 /chat/completions 时不会出现双斜杠）。
 *
 * @param raw 原始地址
 * @param fallback 回退地址
 */
export function normalizeBaseUrl(raw: string | undefined, fallback: string = DEFAULT_DEEPSEEK_BASE_URL): string {
  const value = (raw ?? '').trim();
  if (value === '') return fallback;
  // 允许用户只填 api.deepseek.com 这类主机名
  const withProtocol = /^https?:\/\//i.test(value) ? value : `https://${value}`;
  return withProtocol.replace(/\/+$/, '');
}

/**
 * 校验 MCP 服务地址必须为合法的 http/https URL。
 *
 * @param raw 原始地址
 * @param fallback 回退地址
 */
export function normalizeServerUrl(raw: string | undefined, fallback: string = DEFAULT_MCP_SERVER_URL): string {
  const value = (raw ?? '').trim();
  if (value === '') return fallback;
  try {
    const url = new URL(value);
    // 只允许 http/https，避免 file:// 等协议造成意外读取本地文件
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return fallback;
    return url.toString();
  } catch {
    return fallback;
  }
}

/**
 * 从环境变量加载配置。
 *
 * @param env 环境变量对象，默认 process.env；测试可注入
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    mcp: {
      serverUrl: normalizeServerUrl(env.MCP_SERVER_URL),
      // 传输层参数：非法值统一回退，保证脏配置不会阻断启动
      requestTimeoutMs: parsePositiveInt(
        env.MCP_REQUEST_TIMEOUT_MS,
        DEFAULT_MCP_REQUEST_TIMEOUT_MS,
        1_000,
        600_000,
      ),
      connectTimeoutMs: parsePositiveInt(
        env.MCP_CONNECT_TIMEOUT_MS,
        DEFAULT_MCP_CONNECT_TIMEOUT_MS,
        500,
        60_000,
      ),
      maxRetries: parsePositiveInt(env.MCP_MAX_RETRIES, DEFAULT_MCP_MAX_RETRIES, 0, 10),
      retryBaseDelayMs: parsePositiveInt(
        env.MCP_RETRY_BASE_DELAY_MS,
        DEFAULT_MCP_RETRY_BASE_DELAY_MS,
        50,
        10_000,
      ),
      maxEventBytes: parsePositiveInt(
        env.MCP_MAX_EVENT_BYTES,
        DEFAULT_MCP_MAX_EVENT_BYTES,
        1024,
        16 * 1024 * 1024,
      ),
      highWaterMark: parsePositiveInt(
        env.MCP_HIGH_WATER_MARK,
        DEFAULT_MCP_HIGH_WATER_MARK,
        1,
        10_000,
      ),
      keepAliveMaxSockets: parsePositiveInt(
        env.MCP_KEEP_ALIVE_MAX_SOCKETS,
        DEFAULT_MCP_KEEP_ALIVE_MAX_SOCKETS,
        1,
        128,
      ),
    },
    llm: {
      apiKey: (env.DEEPSEEK_API_KEY ?? '').trim(),
      baseUrl: normalizeBaseUrl(env.DEEPSEEK_BASE_URL),
      model: (env.DEEPSEEK_MODEL ?? '').trim() || DEFAULT_DEEPSEEK_MODEL,
      maxTokens: parsePositiveInt(env.LLM_MAX_TOKENS, 4096, 1, 8192),
      temperature: parseFloatInRange(env.LLM_TEMPERATURE, 0.3, 0, 2),
      timeoutMs: parsePositiveInt(env.LLM_TIMEOUT_MS, 60_000, 1_000, 600_000),
    },
    web: {
      port: parsePositiveInt(env.PORT, DEFAULT_WEB_PORT, 1, 65535),
    },
    logLevel: parseLogLevel(env.LOG_LEVEL, 'info'),
  };
}

/**
 * 校验 LLM 配置是否完整。
 *
 * 在服务启动阶段快速失败（fail fast），避免运行到用户提问时才暴露配置问题。
 *
 * @throws {Error} 缺少 API Key 时抛出带操作指引的异常
 */
export function assertLlmConfig(config: AppConfig): void {
  if (!config.llm.apiKey) {
    throw new Error(
      '缺少 DEEPSEEK_API_KEY：请在 .env 中配置 DEEPSEEK_API_KEY=sk-xxx 后再启动客户端',
    );
  }
}

/**
 * 把应用配置转换为 MCP 传输层参数。
 *
 * 抽成函数避免 Web 客户端与 CLI 客户端重复拼装参数。
 *
 * @param appConfig 应用配置
 */
export function toMcpTransportOptions(
  appConfig: AppConfig,
): Omit<StreamableHttpTransportOptions, 'url' | 'logger'> {
  return {
    requestTimeoutMs: appConfig.mcp.requestTimeoutMs,
    connectTimeoutMs: appConfig.mcp.connectTimeoutMs,
    maxRetries: appConfig.mcp.maxRetries,
    retryBaseDelayMs: appConfig.mcp.retryBaseDelayMs,
    maxEventBytes: appConfig.mcp.maxEventBytes,
    highWaterMark: appConfig.mcp.highWaterMark,
    keepAliveMaxSockets: appConfig.mcp.keepAliveMaxSockets,
  };
}

/** 默认配置实例 */
export const config: AppConfig = loadConfig();
