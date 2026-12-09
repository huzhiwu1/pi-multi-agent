#!/usr/bin/env node
/**
 * 全量代码评审的"分块 + 账本"工具。
 *
 * 为什么需要：逐文件读完全仓 ≈ 3 万行，一次塞进上下文必然爆掉——之后 agent 会忘记
 * 前面看过什么、已经决定过什么优化。解法是**每批固定预算 + 结论落账本**：
 *   - 每次只喂一个 chunk（默认 ≤1200 行 / ≤8 个文件）
 *   - 结论写 docs/review-ledger.json（谁看过、发现了什么、哪些已修）
 *   - 下一批从"账本里还 pending 的文件"继续，不依赖上下文记忆
 *
 * 用法：
 *   node scripts/review-chunks.mjs plan            # 打印剩余块
 *   node scripts/review-chunks.mjs next            # 打印下一块（文件列表 + 行数）
 *   node scripts/review-chunks.mjs mark <file>... --findings 2 --status reviewed
 *   node scripts/review-chunks.mjs stats
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";

const LEDGER = "docs/review-ledger.json";
const BUDGET_LINES = 1200;
const BUDGET_FILES = 8;

const load = () => (existsSync(LEDGER) ? JSON.parse(readFileSync(LEDGER, "utf8")) : { version: 1, entries: {} });

const listFiles = () => {
	const out = execFileSync("git", ["ls-files", "extensions/multi-agent"], { encoding: "utf8" });
	return out
		.split("\n")
		.filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
		.sort();
};

const lineCount = (file) => readFileSync(file, "utf8").split("\n").length;

const ledger = load();
const files = listFiles().map((f) => ({
	file: f,
	lines: lineCount(f),
	status: ledger.entries[f]?.status ?? "pending",
}));

const pending = files.filter((f) => f.status === "pending");
const chunks = [];
let current = { files: [], lines: 0 };
for (const f of pending) {
	if (current.files.length && (current.lines + f.lines > BUDGET_LINES || current.files.length >= BUDGET_FILES)) {
		chunks.push(current);
		current = { files: [], lines: 0 };
	}
	current.files.push(f);
	current.lines += f.lines;
}
if (current.files.length) chunks.push(current);

const cmd = process.argv[2] ?? "plan";
if (cmd === "plan") {
	console.log(
		`待评审文件 ${pending.length} / ${files.length}，共 ${chunks.length} 块（预算 ≤${BUDGET_LINES} 行 / ≤${BUDGET_FILES} 文件）`,
	);
	chunks.forEach((c, i) => {
		const names = c.files.map((f) => f.file.replace("extensions/multi-agent/", ""));
		console.log(`\n[块 ${i + 1}] ${c.files.length} 文件 / ${c.lines} 行`);
		for (const n of names) console.log(`  - ${n}`);
	});
} else if (cmd === "next") {
	const c = chunks[0];
	if (!c) {
		console.log("✅ 全部文件已评审");
		process.exit(0);
	}
	console.log(`chunk: ${c.files.length} 文件 / ${c.lines} 行`);
	for (const f of c.files) console.log(`${f.file}\t${f.lines}`);
} else if (cmd === "stats") {
	const done = files.filter((f) => f.status !== "pending").length;
	const findings = Object.values(ledger.entries).reduce((n, e) => n + (e.findings?.length ?? 0), 0);
	console.log(`已评审 ${done}/${files.length} 文件，累计 findings ${findings} 条`);
} else if (cmd === "mark") {
	// 简化：node scripts/review-chunks.mjs mark <file> <findings-json>
	const file = process.argv[3];
	const findings = process.argv[4] ? JSON.parse(process.argv[4]) : [];
	if (!file) throw new Error("mark 需要文件路径");
	ledger.entries[file] = { status: "reviewed", reviewedAt: new Date().toISOString(), findings };
	writeFileSync(LEDGER, JSON.stringify(ledger, null, 2) + "\n");
	console.log(`已记录 ${file}: ${findings.length} 条`);
} else {
	console.log("未知命令：plan | next | stats | mark");
}
