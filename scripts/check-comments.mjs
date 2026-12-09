#!/usr/bin/env node
/**
 * 注释守门：新增/改动的生产代码必须留下"为什么"。
 *
 * 起因：同一条规则写了两遍 AGENTS.md，codex 仍然交回 8~12% 注释率、且多是空行的模块。
 * 靠提醒没用，改成机器判据：
 *   1. 新增文件(未跟踪/A) 必须以 /** 模块头开头（3 行以上）
 *   2. 任意改动文件，注释行占比 ≥ 4%（去掉空行后计算）
 *   3. 单文件 > 200 行且注释行 < 5 → 直接失败
 * 测试文件与 .json 不参与（断言本身就是规格）。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const MIN_RATIO = 0.04;
const root = new URL("..", import.meta.url).pathname;
const git = (args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

// Compare with HEAD so staged and unstaged edits face the same gate. Untracked modules need a separate listing because git diff omits them.
let changed = [];
try {
	changed = [
		...git(["diff", "--name-only", "HEAD"]).split("\n"),
		...git(["ls-files", "--others", "--exclude-standard"]).split("\n"),
	].filter(Boolean);
} catch {
	console.error("check-comments: 无法读取 git 状态（不是仓库？）");
	process.exit(2);
}

const files = [...new Set(changed)].filter(
	(f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.includes("/schema/") && existsSync(`${root}${f}`),
);

const problems = [];
for (const file of files) {
	const text = readFileSync(`${root}${file}`, "utf8");
	const lines = text.split("\n");
	const isNew = git(["ls-files", "--others", "--exclude-standard", file]) !== "";
	const header = /^\s*\/\*\*[\s\S]{40,}?\*\//.test(text.slice(0, 1200));
	const code = lines.filter((l) => l.trim() !== "").length;
	const comments = lines.filter((l) => /^\s*(\/\/|\*|\/\*)/.test(l)).length;
	const ratio = code === 0 ? 1 : comments / code;
	if (isNew && !header) problems.push(`${file}: 新增文件缺少模块头注释（/** ... */，说明为什么存在、边界、契约）`);
	if (ratio < MIN_RATIO)
		problems.push(`${file}: 注释占比 ${(ratio * 100).toFixed(1)}%（${comments}/${code} 行），低于 ${MIN_RATIO * 100}%`);
	if (lines.length > 200 && comments < 5) problems.push(`${file}: ${lines.length} 行只有 ${comments} 行注释，说明性严重不足`);
}

if (problems.length) {
	console.error("✖ 注释守门未通过（规则见 AGENTS.md「注释是交付物的一部分」）：");
	for (const p of problems) console.error(`  - ${p}`);
	console.error("\n补的是「为什么」：模块头 / 非显然决策 / 反直觉处；不要写 // 设置 X。");
	process.exit(1);
}
console.log(`✅ 注释守门通过（检查 ${files.length} 个文件）`);
