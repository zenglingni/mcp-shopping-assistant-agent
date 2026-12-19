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
    /** MCP SSE 服务地址 */
    serverUrl: string;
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

/** 默认 MCP 服务地址 */
export const DEFAULT_MCP_SERVER_URL = 'http://localhost:8083/sse';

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

/** 默认配置实例 */
export const config: AppConfig = loadConfig();
