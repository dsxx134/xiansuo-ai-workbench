#!/usr/bin/env node
// 线索 AI 工作台 · 质量评测 CLI（离线 25 黄金用例 + 可选 --live 在线 Smoke）
// 用法：
//   npm run eval
//   npm run eval -- --live
//   npm run eval -- --json
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { formatEvalScorecard, runEval } from "../src/eval/runner.ts";

const argv = process.argv.slice(2);
const live = argv.includes("--live");
const jsonOutput = argv.includes("--json");
const outIdx = argv.indexOf("--out");
const outPath = outIdx >= 0 && argv[outIdx + 1] ? resolve(argv[outIdx + 1]) : "";

const report = await runEval({ live });

if (outPath) {
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}

if (jsonOutput) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(formatEvalScorecard(report));
}

if (!report.passed) {
  process.exit(1);
}
