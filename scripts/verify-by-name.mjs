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
void known;
// 优先用仓库自己的编译+测试入口，绕开 pnpm 的版本/策略差异：
// 曾经 pnpm 直接报错、一行测试都没跑，脚本却打印"0 个失败"（假绿灯）。
const hasLocalTsc = existsSync(new URL("../node_modules/.bin/tsc", import.meta.url));
// 同 test.mjs：目录必须可覆盖，否则并行写任务的闸门会互相覆盖（假失败）
const testOut = process.env.PI_TEST_OUT ?? "/tmp/pi-multi-agent-test";
const cmd = hasLocalTsc
	? `rm -rf ${testOut} && ./node_modules/.bin/tsc -p tsconfig.test.json --outDir ${testOut} && PI_TEST_OUT=${testOut} node scripts/test.mjs`
	: "pnpm_config_store_dir=${pnpm_config_store_dir:-/tmp/pi-ark-pnpm-store} pnpm test";
const run = spawnSync("bash", ["-lc", cmd], {
	encoding: "utf8",
	env: { ...process.env, pnpm_config_store_dir: process.env.pnpm_config_store_dir ?? "/tmp/pi-ark-pnpm-store" },
	maxBuffer: 64 * 1024 * 1024,
});
const out = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;

/**
 * 判词（纯函数，便于自验）：把"输出 + 退出码 + 已知不稳定集合"映射成结论。
 *
 * 为什么要有它：原实现只要"解析到的失败名都在已知集合里"就 exit 0，
 * 于是一旦输出格式变了/解析不到失败名，`names=[]` 会让**真实失败**也变绿灯（评审点名的 fail-open）。
 * 任何"非零退出但解析不到失败名"的情形都必须失败，而不是放行。
 */
export function verdictOf({ out: text, status, known }) {
	const names = [
		...new Set([
			...[...text.matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1].trim()),
			...[...text.matchAll(/^✖ (.+?)(?: \(\d[\d.]*ms\))?$/gm)].map((m) => m[1].trim()),
		]),
	].filter((n) => n && n !== "failing tests:");

	// 测试是否真的跑过：没有用例汇总行 = 没跑（曾经 pnpm 报错、一行没跑却打印"0 个失败"）
	const summary = text.match(/(?:ℹ tests|# tests)\s+(\d+)/);
	if (!summary) return { code: 2, reason: "测试没有真正执行（未找到用例汇总行）", names };
	const failMatch = text.match(/(?:ℹ fail|# fail)\s+(\d+)/);
	const summaryFail = failMatch ? Number(failMatch[1]) : 0;

	// 汇总说"有失败"，但我们一个名字都没解析到 → 解析规则已失效，不能放行
	if (summaryFail > 0 && names.length === 0) {
		return { code: 2, reason: `汇总显示 ${summaryFail} 个失败，但解析到 0 个失败名（输出格式可能变了）`, names };
	}
	// 进程非零退出却拿不到任何失败名：可能是编译失败、崩溃、被杀，一律失败
	if (status !== 0 && names.length === 0) {
		return { code: 2, reason: `进程退出码 ${status} 且解析到 0 个失败名`, names };
	}
	const unexpected = names.filter((n) => !known.has(n));
	if (unexpected.length) return { code: 1, reason: "新增失败（必须修）", names, unexpected };
	return { code: 0, reason: "没有新增失败", names, unexpected };
}

const verdict = verdictOf({ out, status: run.status, known });

if (process.argv.includes("--self-test")) {
	// 自验：六种伪输出必须被判对（B4 的四道闸要求"验证器自己也要被验证"）
	const cases = [
		{ name: "无汇总行", text: "boom", status: 1, expect: 2 },
		{ name: "有失败名且在已知集合", text: "ℹ tests 5\nℹ fail 1\n✖ known-one (12ms)\n", status: 1, expect: 0 },
		{ name: "有失败名但不在集合", text: "ℹ tests 5\nℹ fail 1\n✖ new-one (3ms)\n", status: 1, expect: 1 },
		{ name: "汇总有失败但零失败名（解析失效）", text: "ℹ tests 5\nℹ fail 2\n", status: 1, expect: 2 },
		{ name: "全绿", text: "ℹ tests 5\nℹ fail 0\n", status: 0, expect: 0 },
		{ name: "全绿但进程非零（崩溃/被杀）", text: "ℹ tests 5\nℹ fail 0\n", status: 137, expect: 2 },
	];
	const fixtures = new Set(["known-one"]);
	let bad = 0;
	for (const c of cases) {
		const got = verdictOf({ out: c.text, status: c.status, known: fixtures }).code;
		if (got !== c.expect) {
			console.error(`✖ 自验失败「${c.name}」：期望 exit ${c.expect}，实际 ${got}`);
			bad++;
		}
	}
	if (bad) process.exit(1);
	console.log(`✅ 验证器自验通过（${cases.length} 种伪输出全部 fail-closed）`);
	process.exit(0);
}

console.log(`失败用例 ${verdict.names.length} 个（其中已知不稳定 ${verdict.names.length - (verdict.unexpected?.length ?? 0)} 个）`);
if (verdict.code === 2) {
	console.error(`✖ 验收失败：${verdict.reason}`);
	console.error(`  命令：${cmd}`);
	console.error(`  退出码：${run.status}`);
	console.error(out.trim().split("\n").slice(-6).join("\n"));
	process.exit(2);
}
if (verdict.code === 1) {
	console.error("\n新增失败（必须修）：");
	for (const n of verdict.unexpected) console.error(`  ✖ ${n}`);
	process.exit(1);
}
console.log("✅ 没有新增失败：全部落在已知不稳定集合内");
process.exit(0);
