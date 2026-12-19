#!/bin/bash
# 启动 Web 客户端（开发模式）
# 说明：模型与密钥统一从 .env 读取（DEEPSEEK_API_KEY / DEEPSEEK_BASE_URL / DEEPSEEK_MODEL）。
set -e
cd "$(dirname "$0")"
if [ ! -f .env ]; then
  echo "未找到 .env，请先执行: cp .env.example .env 并填写 DEEPSEEK_API_KEY"
  exit 1
fi
npx tsx src/web-client.ts
