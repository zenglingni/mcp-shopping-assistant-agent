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
 * 交互设计：
 * - 读取输入用 readline-sync（阻塞式），因此"一问一答"顺序天然串行，无需并发保护；
 * - 加载动画用 ora：首次文本增量或首次工具调用时停止，避免 spinner 与流式正文交错刷屏；
 * - 事件渲染只依赖 Agent 的 emit 事件（text_delta / tool_call_request / tool_call_result），
 *   与 Web 层共用同一套编排逻辑，两者差异仅在于"事件如何展示"。
 *
 * 说明：本文件包含 readline 交互等副作用，属于进程入口，排除在覆盖率统计之外。
 */
import 'dotenv/config';
import chalk from 'chalk';
import ora from 'ora';
import readlineSync from 'readline-sync';
import { assertLlmConfig, config, toMcpTransportOptions } from './config.js';
import { createLogger } from './logger.js';
import { createDeepSeekClient } from './llm/deepseek-client.js';
import { createShoppingAgent } from './agent/shopping-agent.js';
import { connectMcpServer } from './mcp/connect.js';
import { toOpenAiTools } from './utils.js';

const logger = createLogger(config.logLevel);

/**
 * 程序主流程。
 *
 * 结构：三段式——前置装配（配置校验 + MCP 连接 + LLM/Agent 创建）、
 * 交互循环（读输入 → 调 Agent → 渲染事件 → 累积历史）、
 * 收尾（finally 中关闭 MCP 连接）。
 *
 * @throws 配置缺失、MCP 连接失败或 tools/list 失败（由顶层 catch 统一退出）
 *
 * 副作用：标准输出打印、阻塞式读取用户输入、持有 MCP 连接。
 */
async function main(): Promise<void> {
  assertLlmConfig(config);

  console.log(chalk.cyan('================================================'));
  console.log(chalk.cyan('         智能商城 MCP 客户端 (DeepSeek)          '));
  console.log(chalk.cyan('================================================'));

  const spinner = ora('正在连接到 MCP 服务器...').start();
  let connection;
  try {
    connection = await connectMcpServer(config.mcp.serverUrl, {
      logger,
      transport: toMcpTransportOptions(config),
    });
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

    // Agent 复用同一个 MCP 连接：callTool 包了一层闭包，
    // 用非空断言是因为上面的 connectMcpServer 已成功（失败会直接跳出 try）
    const agent = createShoppingAgent({
      llm,
      callTool: (name, args) => connection!.callTool(name, args),
      tools: toolDefinitions,
      logger,
    });

    /** 对话历史（仅保留 user / assistant 的纯文本） */
    const history: Array<{ role: 'user' | 'assistant'; content: string }> = [];

    // 交互循环：空输入直接重问；输入 exit（不区分大小写）退出
    while (true) {
      const question = readlineSync.question(chalk.green('\n请输入您的问题 (输入 "exit" 结束): '));
      if (question.trim().toLowerCase() === 'exit') break;
      if (question.trim() === '') continue;

      const thinking = ora('AI 正在思考...').start();
      try {
        // firstToken 用于"只停止一次 spinner"：ora.stop() 重复调用会残留换行，
        // 因此用该标志保证只在第一个可见输出到来时收尾。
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
              // 直接写 stdout 而不是 console.log：避免每个增量都换行，实现连续流式输出
              process.stdout.write(event.content ?? '');
            }
            if (event.type === 'tool_call_request') {
              const data = event.data as { name?: string } | undefined;
              // 工具调用前先停 spinner，否则进度动画会和工具日志互相覆盖
              thinking.stop();
              console.log(chalk.yellow(`\n[工具调用] ${data?.name ?? 'unknown'}`));
            }
            if (event.type === 'tool_call_result') {
              const data = event.data as { result?: string; error?: string } | undefined;
              // 成功用蓝色、失败用红色，便于在终端中快速区分
              console.log(
                data?.error
                  ? chalk.red(`[工具失败] ${data.error}`)
                  : chalk.blue(`[工具结果] ${data?.result ?? ''}`),
              );
            }
          },
        });

        // 全程没有 text_delta（例如只有工具调用，或模型返回空文本）时兜底收尾 spinner；
        // ora 对已停止的实例再次 succeed 不会报错，属于宽容处理。
        if (firstToken) thinking.succeed('AI 回复完成');
        console.log();

        // 记录多轮上下文：只存纯文本，工具调用轨迹由 Agent 在每轮内部重建，
        // 因此 CLI 的历史不会包含 role:"tool" 消息（后端也不接受这种历史）
        history.push({ role: 'user', content: question });
        history.push({ role: 'assistant', content: result.text });
      } catch (error) {
        // 单轮失败不退出程序：提示原因后继续接受下一个问题
        thinking.fail(`调用失败: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    console.log(chalk.cyan('\n感谢使用，再见！'));
  } finally {
    // 无论正常退出还是抛错，都尽力关闭 MCP 连接（close 失败不掩盖原始错误）
    await connection?.close().catch(() => undefined);
  }
}

// 顶层错误处理：打印完整错误对象（含堆栈）便于排查，并以非 0 退出码结束进程
main()
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    console.error(chalk.red('程序运行出错:'), error);
    process.exit(1);
  });
