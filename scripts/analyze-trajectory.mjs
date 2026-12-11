#!/usr/bin/env node
// 线索 AI 工作台 · 历史轨迹与运行日志 UX/AI 洞察分析 CLI
// 用法：
//   npm run insights
//   npm run insights -- --days 30
//   npm run insights -- --telemetry-dir /path/to/telemetry --log-dir /path/to/logs
//   npm run insights -- --json
import { resolve } from 'node:path';
import { formatTrajectoryInsightsMarkdown } from '../src/lib/trajectory-insights.ts';
import { collectTrajectoryInsights } from '../src/lib/trajectory-insights.server.ts';

function readArgValue(argv, flag) {
  const eqPrefix = `${flag}=`;
  for (let i = 0; i < argv.length; i += 1) {
    const cur = argv[i];
    if (cur === flag) {
      const next = argv[i + 1];
      return next && !next.startsWith('--') ? next : '';
    }
    if (cur && cur.startsWith(eqPrefix)) {
      return cur.slice(eqPrefix.length);
    }
  }
  return '';
}

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  console.log(
    [
      '线索 AI 工作台 · 历史轨迹与 UX/AI 洞察 CLI',
      '',
      '用法：',
      '  npm run insights [-- --days <N>] [--telemetry-dir <目录>] [--log-dir <目录>] [--json]',
      '',
      '选项：',
      '  --days <N>              统计窗口天数（默认 14，上限 90）',
      '  --telemetry-dir <目录>  指定遥测 JSONL 目录（默认扫描 TELEMETRY_LOG_DIR 与本机配置目录 telemetry/）',
      '  --log-dir <目录>        指定结构化运行日志目录（默认读取 LOG_DIR 下的 work-YYYY-MM-DD.log）',
      '  --json                  输出原始 JSON（含 sources 与 report）',
      '  -h, --help              显示此帮助信息',
    ].join('\n'),
  );
  process.exit(0);
}

const jsonOutput = argv.includes('--json');
const rawDays = readArgValue(argv, '--days');
const parsedDays = rawDays ? Number(rawDays) : undefined;
const telemetryDirRaw = readArgValue(argv, '--telemetry-dir');
const logDirRaw = readArgValue(argv, '--log-dir');

const result = await collectTrajectoryInsights({
  ...(parsedDays !== undefined && Number.isFinite(parsedDays) ? { windowDays: parsedDays } : {}),
  ...(telemetryDirRaw ? { telemetryDir: resolve(telemetryDirRaw) } : {}),
  ...(logDirRaw ? { logDir: resolve(logDirRaw) } : {}),
});

if (jsonOutput) {
  console.log(JSON.stringify(result, null, 2));
} else {
  const md = formatTrajectoryInsightsMarkdown(result.report);
  console.log(md.trimEnd());
  console.log(
    `\n> 扫描数据源：遥测文件 ${result.sources.telemetryFiles} 个 ｜ 运行日志 ${result.sources.logFiles} 个 ｜ 历史任务事件 ${result.sources.taskEvents} 条`,
  );
}
