#!/bin/bash
# 启动 CLI 客户端（开发模式）
# 说明：模型与密钥统一从 .env 读取（DEEPSEEK_API_KEY / DEEPSEEK_BASE_URL / DEEPSEEK_MODEL），
# 不再需要在启动脚本中硬编码任何 API Key。
set -e
cd "$(dirname "$0")"
if [ ! -f .env ]; then
  echo "未找到 .env，请先执行: cp .env.example .env 并填写 DEEPSEEK_API_KEY"
  exit 1
fi
npx tsx src/cli-client.ts
