#!/usr/bin/env node
/**
 * 测试质量门禁脚本（CI / pre-commit 统一入口）。
 *
 * 执行内容：
 * 1. 运行全量测试 + 覆盖率（vitest 内部已配置阈值，未达标会直接失败）；
 * 2. 校验 reports/test-results.json 中不存在失败用例；
 * 3. 校验 coverage/coverage-summary.json 的行/分支覆盖率硬指标；
 * 4. 输出门禁结论（通过/不通过）并以对应退出码结束。
 *
 * 退出码：0 = 通过；1 = 不通过。
 */
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const COVERAGE_SUMMARY = path.join(ROOT, 'coverage', 'coverage-summary.json');
const TEST_RESULTS = path.join(ROOT, 'reports', 'test-results.json');

/** 门禁阈值（与 vitest.config.ts 保持一致） */
const THRESHOLDS = { lines: 90, branches: 85, functions: 85, statements: 90 };

/** 读取 JSON 文件，失败返回 null */
function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/** 输出分割线标题 */
function title(text) {
  console.log(`\n========== ${text} ==========`);
}

title('执行全量测试与覆盖率');
try {
  execSync('npx vitest run --coverage --reporter=default --reporter=json --outputFile.json=reports/test-results.json', {
    stdio: 'inherit',
    cwd: ROOT,
  });
} catch {
  console.error('\n❌ 质量门禁未通过：存在失败用例或覆盖率未达标');
  process.exit(1);
}

title('校验覆盖率硬指标');
const summary = readJson(COVERAGE_SUMMARY);
if (!summary?.total) {
  console.error('❌ 未找到覆盖率报告 coverage/coverage-summary.json');
  process.exit(1);
}

let coveragePassed = true;
for (const [metric, threshold] of Object.entries(THRESHOLDS)) {
  const actual = summary.total[metric]?.pct ?? 0;
  const ok = actual >= threshold;
  coveragePassed = coveragePassed && ok;
  console.log(`${ok ? '✅' : '❌'} ${metric}: ${actual}%（阈值 ${threshold}%）`);
}

title('校验用例执行结果');
const results = readJson(TEST_RESULTS);
if (!results) {
  console.error('❌ 未找到测试结果 reports/test-results.json');
  process.exit(1);
}

const failed = results.numFailedTests ?? 0;
const total = results.numTotalTests ?? 0;
const passed = results.numPassedTests ?? 0;
console.log(`用例总数: ${total}，通过: ${passed}，失败: ${failed}`);

if (failed > 0 || !coveragePassed) {
  console.error('\n❌ 质量门禁未通过，禁止合并');
  process.exit(1);
}

console.log('\n✅ 质量门禁通过：可以合并');
