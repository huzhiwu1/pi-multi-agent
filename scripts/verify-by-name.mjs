#!/usr/bin/env node
/**
 * 按「失败用例名」验收，而不是按失败数量。
 *
 * 起因：codex 桥有一批真实 spawn 进程 + 定时器的用例，同一份代码连跑两次会给出 7 或 8 个失败，
 * 两个并行派发的 agent 同时跑全量测试时更会各自看到 15 个失败 —— 它们都以为自己弄坏了，
 * 于是把好的重构丢掉了。数量标准不可用，只能看「失败的名字是不是已知的那些」。
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const baseline = JSON.parse(readFileSync(new URL("./test-baseline.json", import.meta.url), "utf8")).knownFlaky;
const known = new Set(baseline);
// 优先用仓库自己的编译+测试入口，绕开 pnpm 的版本/策略差异：
// 曾经 pnpm 直接报错、一行测试都没跑，脚本却打印"0 个失败"（假绿灯）。
const hasLocalTsc = existsSync(new URL("../node_modules/.bin/tsc", import.meta.url));
const cmd = hasLocalTsc
	? "rm -rf /tmp/pi-multi-agent-test && ./node_modules/.bin/tsc -p tsconfig.test.json && node scripts/test.mjs"
	: "pnpm_config_store_dir=${pnpm_config_store_dir:-/tmp/pi-ark-pnpm-store} pnpm test";
const run = spawnSync("bash", ["-lc", cmd], {
	encoding: "utf8",
	env: { ...process.env, pnpm_config_store_dir: process.env.pnpm_config_store_dir ?? "/tmp/pi-ark-pnpm-store" },
	maxBuffer: 64 * 1024 * 1024,
});
const out = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
// 两套输出格式都要认：TAP（stdout 被捕获时）是 `not ok N - name`，
// 行内汇总（stdio inherit 时）是 `✖ name (123ms)`。
const names = [
	...new Set([
		...[...out.matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1].trim()),
		...[...out.matchAll(/^✖ (.+?)(?: \(\d[\d.]*ms\))?$/gm)].map((m) => m[1].trim()),
	]),
].filter((n) => n && n !== "failing tests:");

// 假绿灯守卫：测试必须真的跑过（找到用例汇总行），否则直接失败。
if (!/(?:ℹ tests|# tests)\s+\d+/.test(out)) {
	console.error("✖ 验收失败：测试没有真正执行（未找到用例汇总行）。");
	console.error(`  命令：${cmd}`);
	console.error(`  退出码：${run.status}`);
	console.error(out.trim().split("\n").slice(-6).join("\n"));
	process.exit(2);
}
const unexpected = names.filter((n) => !known.has(n));
console.log(`失败用例 ${names.length} 个（其中已知不稳定 ${names.length - unexpected.length} 个）`);
if (unexpected.length) {
	console.error("\n新增失败（必须修）：");
	for (const n of unexpected) console.error(`  ✖ ${n}`);
	process.exit(1);
}
console.log("✅ 没有新增失败：全部落在已知不稳定集合内");
process.exit(0);
