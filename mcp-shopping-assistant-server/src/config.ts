/**
 * 服务端配置加载器（Streamable HTTP 版）。
 *
 * 设计原则：
 * 1. 所有配置集中在本文件解析与校验，业务代码只依赖强类型的 ServerConfig；
 * 2. 非法环境变量一律"回退到安全默认值"，保证脏配置不会让服务启动失败；
 * 3. 测试可传入自定义 env 对象，无需污染 process.env 即可覆盖边界场景。
 *
 * 与旧版（SSE）的差异：
 * - 新增 mcpEndpoint / sessionIdleTimeoutMs / maxSessions / enableJsonResponse；
 * - HEARTBEAT_INTERVAL 保留为兼容别名，语义升级为"SSE 流保活间隔"，
 *   新配置项为 SSE_KEEPALIVE_INTERVAL，两者同时存在时优先使用新变量。
 */
import 'dotenv/config';
import { LogLevel, parseLogLevel } from './logger.js';

/** 服务端运行期配置 */
export interface ServerConfig {
  /** HTTP 监听端口 */
  port: number;
  /** CORS 允许的来源；'*' 表示允许全部 */
  allowedOrigins: string[] | '*';
  /** 日志级别 */
  logLevel: LogLevel;
  /** MCP 端点路径（默认 /mcp，必须由 / 开头） */
  mcpEndpoint: string;
  /**
   * SSE 流保活间隔（毫秒）。
   *
   * Streamable HTTP 的响应流在长耗时工具调用期间可能被代理判定为空闲，
   * 传输层会按该间隔写入 SSE 注释帧；设置为 0 表示关闭保活。
   */
  keepAliveIntervalMs: number;
  /** 单个 MCP 请求体允许的最大体积（字节），防止超大报文打爆内存 */
  maxMessageBytes: number;
  /** 会话空闲超时（毫秒），超时后自动回收，避免内存泄漏 */
  sessionIdleTimeoutMs: number;
  /** 允许同时存在的最大会话数，超出后返回 503 */
  maxSessions: number;
  /** 是否以 JSON（而非 SSE 流）返回工具调用结果，仅影响协议层编码方式 */
  enableJsonResponse: boolean;
  /** MCP 服务元信息 */
  serverInfo: {
    /** 服务名，会在 MCP initialize 响应中返回给客户端 */
    name: string;
    /** 服务版本，同时用于 /health 探活响应，便于灰度时区分实例 */
    version: string;
  };
}

/** 默认端口（与原项目保持一致，避免破坏既有启动脚本） */
export const DEFAULT_PORT = 8083;

/** 默认 MCP 端点 */
export const DEFAULT_MCP_ENDPOINT = '/mcp';

/** 默认单条消息体积上限：1MB。MCP 工具调用参数远小于该值 */
export const DEFAULT_MAX_MESSAGE_BYTES = 1024 * 1024;

/** 默认 SSE 保活间隔：15 秒（与传输层默认值一致） */
export const DEFAULT_KEEP_ALIVE_MS = 15_000;

/** 默认会话空闲超时：30 分钟 */
export const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 30 * 60 * 1000;

/** 默认最大并发会话数 */
export const DEFAULT_MAX_SESSIONS = 100;

/**
 * 解析端口号。
 *
 * 合法范围：1 ~ 65535 的整数；非法输入回退到 fallback，保证服务不会因脏配置崩溃。
 *
 * @param raw 原始环境变量值
 * @param fallback 回退端口
 */
export function parsePort(raw: string | undefined, fallback: number = DEFAULT_PORT): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) return fallback;
  return value;
}

/**
 * 解析 CORS 允许来源。
 *
 * - 未配置或配置为 "*" → 返回 '*'（允许所有来源）
 * - 逗号分隔的列表 → 去除空白项后返回数组
 *
 * @param raw 原始环境变量值，例如 "http://localhost:3000,https://example.com"
 */
export function parseAllowedOrigins(raw: string | undefined): string[] | '*' {
  if (raw === undefined) return '*';
  const normalized = raw.trim();
  if (normalized === '' || normalized === '*') return '*';
  const origins = normalized
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return origins.length > 0 ? origins : '*';
}

/**
 * 解析正整数配置（用于会话超时、消息体积上限等）。
 *
 * @param raw 原始环境变量值
 * @param fallback 回退值
 * @param min 允许的最小值（含）
 * @param max 允许的最大值（含）
 */
export function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) return fallback;
  return value;
}

/**
 * 解析非负整数配置（用于可关闭的保活间隔，0 表示关闭）。
 *
 * @param raw 原始环境变量值
 * @param fallback 回退值
 * @param max 允许的最大值（含）
 */
export function parseNonNegativeInt(raw: string | undefined, fallback: number, max: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > max) return fallback;
  return value;
}

/**
 * 解析布尔开关。
 *
 * 兼容 "true/1/yes/on" 四种写法（大小写不敏感），其余输入一律回退。
 *
 * @param raw 原始环境变量值
 * @param fallback 回退值
 */
export function parseBoolean(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
  const normalized = raw.trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
  if (['false', '0', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

/**
 * 解析 MCP 端点路径。
 *
 * 规则：必须以 "/" 开头、不含空白字符、不以 "/" 结尾（根路径 "/" 除外）。
 *
 * @param raw 原始路径
 * @param fallback 回退路径
 */
export function parseEndpoint(raw: string | undefined, fallback: string = DEFAULT_MCP_ENDPOINT): string {
  const value = (raw ?? '').trim();
  if (value === '') return fallback;
  // 必须以 "/" 开头（否则不是合法路径）、不得含空白（避免拼出不可路由的 URL）
  if (!value.startsWith('/') || /\s/.test(value)) return fallback;
  // 统一去掉结尾多余的 "/"：Express 路由与客户端拼接路径时对尾斜杠敏感，
  // 归一化后 "/mcp" 与 "/mcp/" 视为同一端点，避免出现 404
  if (value.length > 1 && value.endsWith('/')) return value.replace(/\/+$/, '');
  return value;
}

/**
 * 从环境变量加载并校验服务端配置。
 *
 * 每个字段都独立解析并带默认值，因此"部分变量缺失/写错"不会影响其它字段，
 * 也不会让进程启动失败——这是本项目的显式取舍：可用性优先于配置严格性。
 *
 * 副作用说明：每个解析函数都是纯函数，本函数本身也不修改 env；
 * 真正的副作用（读取 .env 文件注入 process.env）发生在文件顶部 `import 'dotenv/config'`。
 *
 * @param env 环境变量对象，默认 process.env；测试中可传入构造的对象
 * @returns 全部字段已填充默认值的强类型配置，使用方无需再判空
 */
export function loadServerConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  // 兼容旧变量：HEARTBEAT_INTERVAL 在 SSE 时代表示心跳，现在等价于 SSE 保活间隔
  const keepAliveRaw = env.SSE_KEEPALIVE_INTERVAL ?? env.HEARTBEAT_INTERVAL;

  return {
    port: parsePort(env.PORT),
    allowedOrigins: parseAllowedOrigins(env.ALLOWED_ORIGINS),
    logLevel: parseLogLevel(env.LOG_LEVEL, 'info'),
    mcpEndpoint: parseEndpoint(env.MCP_ENDPOINT),
    // 保活间隔上限 5 分钟：再大就失去"防代理超时"的意义，反而让排查变难
    keepAliveIntervalMs: parseNonNegativeInt(keepAliveRaw, DEFAULT_KEEP_ALIVE_MS, 300_000),
    // 请求体下限 1KB / 上限 10MB：太小会误杀正常参数，太大则失去防打爆内存的意义
    maxMessageBytes: parsePositiveInt(
      env.MAX_MESSAGE_BYTES,
      DEFAULT_MAX_MESSAGE_BYTES,
      1024,
      10 * 1024 * 1024,
    ),
    // 空闲超时下限 10s（避免配置过小导致会话刚建立就被回收）/ 上限 24h
    sessionIdleTimeoutMs: parsePositiveInt(
      env.MCP_SESSION_IDLE_TIMEOUT,
      DEFAULT_SESSION_IDLE_TIMEOUT_MS,
      10_000,
      24 * 60 * 60 * 1000,
    ),
    // 会话数上限至少为 1，否则服务将完全无法接受 initialize
    maxSessions: parsePositiveInt(env.MCP_MAX_SESSIONS, DEFAULT_MAX_SESSIONS, 1, 10_000),
    enableJsonResponse: parseBoolean(env.MCP_JSON_RESPONSE, false),
    serverInfo: {
      // 空字符串同样视为未配置，回退到内置默认值
      name: env.MCP_SERVER_NAME?.trim() || 'mcp-shopping-assistant-server',
      version: env.MCP_SERVER_VERSION?.trim() || '1.0.0',
    },
  };
}

/**
 * 默认配置实例（模块加载时读取一次环境变量）。
 *
 * 只在模块首次被 import 时解析一次，保证同一进程内所有模块看到完全一致的配置；
 * 需要自定义配置的场景（测试、多实例）应显式调用 loadServerConfig(customEnv)。
 */
export const serverConfig: ServerConfig = loadServerConfig();
