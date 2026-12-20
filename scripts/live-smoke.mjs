#!/usr/bin/env node
/**
 * 真实 DeepSeek 连通性冒烟脚本（默认不随 CI 执行）。
 *
 * 安全说明：
 * - 该脚本会从 .env 读取 DEEPSEEK_API_KEY 并向 https://api.deepseek.com 发起一次最小请求；
 * - 只有你本人在本机显式执行时才会发生网络外发，CI 与自动化测试不会调用它；
 * - 脚本只输出状态码、模型名与回复内容，不会打印 API Key。
 *
 * 使用（在仓库根目录执行即可，脚本会自动定位 client 的 .env）：
 *   npm run smoke:live
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 仓库根目录（scripts 的上一级） */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 极简 .env 解析：不依赖 dotenv，避免脚本从根目录执行时解析不到依赖。
 *
 * @param {string} filePath .env 文件路径
 * @returns {Record<string, string>}
 */
function parseEnvFile(filePath) {
  const env = {};
  if (!fs.existsSync(filePath)) return env;

  for (const rawLine of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const separator = line.indexOf('=');
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    // 去掉首尾引号（兼容 KEY="value" 写法）
    const value = line
      .slice(separator + 1)
      .trim()
      .replace(/^['"]|['"]$/g, '');
    env[key] = value;
  }
  return env;
}

// 优先使用客户端 .env，其次根目录 .env；已存在的系统环境变量优先级最高
const envFile = path.join(ROOT, 'mcp-shopping-assistant-client', '.env');
const fileEnv = parseEnvFile(fs.existsSync(envFile) ? envFile : path.join(ROOT, '.env'));

const apiKey = (process.env.DEEPSEEK_API_KEY || fileEnv.DEEPSEEK_API_KEY || '').trim();
const baseUrl = (process.env.DEEPSEEK_BASE_URL || fileEnv.DEEPSEEK_BASE_URL || 'https://api.deepseek.com')
  .trim()
  .replace(/\/+$/, '');
const model = (process.env.DEEPSEEK_MODEL || fileEnv.DEEPSEEK_MODEL || 'deepseek-chat').trim();

console.log(`配置文件: ${fs.existsSync(envFile) ? path.relative(ROOT, envFile) : '(未找到 client/.env)'}`);

if (!apiKey) {
  console.error('缺少 DEEPSEEK_API_KEY，请先在 mcp-shopping-assistant-client/.env 中配置');
  process.exit(1);
}

const endpoint = `${baseUrl}/chat/completions`;
console.log(`模型: ${model}`);
console.log(`地址: ${endpoint}`);
console.log(`Key: ${apiKey.slice(0, 6)}****（已脱敏）`);

try {
  const startedAt = Date.now();
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: '只回复两个字：可用' }],
      max_tokens: 16,
      stream: false,
    }),
  });

  const bodyText = await response.text();
  console.log(`HTTP 状态: ${response.status}（耗时 ${Date.now() - startedAt}ms）`);

  if (!response.ok) {
    console.error(`调用失败: ${bodyText.slice(0, 200)}`);
    process.exit(1);
  }

  const data = JSON.parse(bodyText);
  console.log(`返回模型: ${data.model}`);
  console.log(`回复内容: ${data.choices?.[0]?.message?.content ?? '(空)'}`);
  console.log(`Token 用量: ${JSON.stringify(data.usage ?? {})}`);
  console.log('✅ DeepSeek 连通性验证通过');
} catch (error) {
  console.error(`网络异常: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
