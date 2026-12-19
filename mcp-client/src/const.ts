/**
 * DeepSeek 模型配置（历史副本）。
 *
 * 说明：本目录是早期的客户端示例副本，完整能力（流式工具调用合并、多轮 Agent、
 * 分层测试）请使用 mcp-shopping-assistant-client。这里仅做最小化的模型替换，
 * 以保证仓库内不存在硬编码的火山方舟（ARK）端点与模型 ID。
 */
import 'dotenv/config';

/** 去掉结尾斜杠，避免拼接出双斜杠 */
const BASE_URL = (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').replace(/\/+$/, '');

/** DeepSeek Chat Completions 地址 */
export const DEEPSEEK_API_URL = `${BASE_URL}/chat/completions`;

/** 模型名称，默认 deepseek-chat */
export const DEEPSEEK_MODEL = process.env.DEEPSEEK_MODEL || 'deepseek-chat';

/** API Key（供脚本读取，正式代码请使用 config.ts） */
export const DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY || '';
