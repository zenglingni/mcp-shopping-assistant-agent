#!/usr/bin/env node
/**
 * 真实 DeepSeek 连通性冒烟脚本（默认不随 CI 执行）。
 *
 * 安全说明：
 * - 该脚本会从 .env 读取 DEEPSEEK_API_KEY 并向 https://api.deepseek.com 发起一次最小请求；
 * - 只有你本人在本机显式执行时才会发生网络外发，CI 与自动化测试不会调用它；
 * - 脚本只输出状态码、模型名与回复内容，不会打印 API Key。
 *
 * 使用：
 *   npm run smoke:live
 */
import 'dotenv/config';

const apiKey = (process.env.DEEPSEEK_API_KEY ?? '').trim();
const baseUrl = (process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com').replace(/\/+$/, '');
const model = (process.env.DEEPSEEK_MODEL ?? 'deepseek-chat').trim();

if (!apiKey) {
  console.error('缺少 DEEPSEEK_API_KEY，请先在 mcp-shopping-assistant-client/.env 中配置');
  process.exit(1);
}

const endpoint = `${baseUrl}/chat/completions`;
console.log(`模型: ${model}`);
console.log(`地址: ${endpoint}`);

try {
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
  console.log(`HTTP 状态: ${response.status}`);

  if (!response.ok) {
    // 只截取前 200 字符，避免日志过长；接口错误信息通常不含密钥
    console.error(`调用失败: ${bodyText.slice(0, 200)}`);
    process.exit(1);
  }

  const data = JSON.parse(bodyText);
  console.log(`返回模型: ${data.model}`);
  console.log(`回复内容: ${data.choices?.[0]?.message?.content ?? '(空)'}`);
  console.log('✅ DeepSeek 连通性验证通过');
} catch (error) {
  console.error(`网络异常: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
