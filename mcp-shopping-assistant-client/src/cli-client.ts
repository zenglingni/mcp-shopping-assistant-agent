/**
 * 命令行客户端（CLI）。
 *
 * 流程：连接 MCP 服务 → 获取工具 → 循环读取用户输入 → Agent 调用 DeepSeek 并执行工具。
 *
 * 相对于原实现的关键修复：
 * 1. 不再硬编码 ARK 端点与模型，改用 DeepSeek 配置；
 * 2. 工具调用改为"流式分片合并后再执行"，避免参数残缺；
 * 3. 支持多轮工具调用（例如先查库存再下单）；
 * 4. 工具结果按 OpenAI 协议以 role:"tool" 回填。
 *
 * 说明：本文件包含 readline 交互等副作用，属于进程入口，排除在覆盖率统计之外。
 */
import 'dotenv/config';
import chalk from 'chalk';
import ora from 'ora';
import readlineSync from 'readline-sync';
import { assertLlmConfig, config } from './config.js';
import { createLogger } from './logger.js';
import { createDeepSeekClient } from './llm/deepseek-client.js';
import { createShoppingAgent } from './agent/shopping-agent.js';
import { connectMcpServer } from './mcp/connect.js';
import { toOpenAiTools } from './utils.js';

const logger = createLogger(config.logLevel);

/** 程序主流程 */
async function main(): Promise<void> {
  assertLlmConfig(config);

  console.log(chalk.cyan('================================================'));
  console.log(chalk.cyan('         智能商城 MCP 客户端 (DeepSeek)          '));
  console.log(chalk.cyan('================================================'));

  const spinner = ora('正在连接到 MCP 服务器...').start();
  let connection;
  try {
    connection = await connectMcpServer(config.mcp.serverUrl, { logger });
    const tools = await connection.listTools();
    const toolDefinitions = toOpenAiTools(tools);

    spinner.succeed(`已连接 MCP 服务器，共 ${toolDefinitions.length} 个工具`);
    for (const tool of toolDefinitions) {
      console.log(chalk.gray(`- ${tool.function.name}: ${tool.function.description ?? ''}`));
    }

    const llm = createDeepSeekClient({
      apiKey: config.llm.apiKey,
      baseUrl: config.llm.baseUrl,
      model: config.llm.model,
      maxTokens: config.llm.maxTokens,
      temperature: config.llm.temperature,
      timeoutMs: config.llm.timeoutMs,
      logger,
    });

    const agent = createShoppingAgent({
      llm,
      callTool: (name, args) => connection!.callTool(name, args),
      tools: toolDefinitions,
      logger,
    });

    /** 对话历史（仅保留 user / assistant 的纯文本） */
    const history: Array<{ role: 'user' | 'assistant'; content: string }> = [];

    while (true) {
      const question = readlineSync.question(chalk.green('\n请输入您的问题 (输入 "exit" 结束): '));
      if (question.trim().toLowerCase() === 'exit') break;
      if (question.trim() === '') continue;

      const thinking = ora('AI 正在思考...').start();
      try {
        let firstToken = true;
        const result = await agent.chat({
          message: question,
          history,
          emit: (event) => {
            if (event.type === 'text_delta') {
              if (firstToken) {
                thinking.stop();
                firstToken = false;
              }
              process.stdout.write(event.content ?? '');
            }
            if (event.type === 'tool_call_request') {
              const data = event.data as { name?: string } | undefined;
              thinking.stop();
              console.log(chalk.yellow(`\n[工具调用] ${data?.name ?? 'unknown'}`));
            }
            if (event.type === 'tool_call_result') {
              const data = event.data as { result?: string; error?: string } | undefined;
              console.log(
                data?.error
                  ? chalk.red(`[工具失败] ${data.error}`)
                  : chalk.blue(`[工具结果] ${data?.result ?? ''}`),
              );
            }
          },
        });

        if (firstToken) thinking.succeed('AI 回复完成');
        console.log();

        // 记录多轮上下文
        history.push({ role: 'user', content: question });
        history.push({ role: 'assistant', content: result.text });
      } catch (error) {
        thinking.fail(`调用失败: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    console.log(chalk.cyan('\n感谢使用，再见！'));
  } finally {
    await connection?.close().catch(() => undefined);
  }
}

main()
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    console.error(chalk.red('程序运行出错:'), error);
    process.exit(1);
  });
