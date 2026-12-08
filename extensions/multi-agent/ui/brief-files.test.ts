import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildBriefing } from "./brief.js";

/**
 * files 摘录必须按「任务的工作目录」解析。
 * 曾经的 bug：resolve(path) 用的是 Pi 进程的 cwd，于是委派到别的仓库时
 * 每个 files 条目都变成「（文件不存在：…）」，agent 只能自己重新探索，
 * 而 §3 白名单又要求它必须改那些文件 —— 结果 agent 直接停下不干活。
 */
test("files 摘录相对任务的 cwd 解析，能读到真实内容", () => {
	const repo = mkdtempSync(join(tmpdir(), "brief-cwd-"));
	try {
		mkdirSync(join(repo, "src"), { recursive: true });
		writeFileSync(join(repo, "src", "target.ts"), "// MARKER-第一行\nexport const x = 1;\n");
		const brief = buildBriefing({ task: "改 src/target.ts", files: ["src/target.ts"] } as any, repo);
		assert.ok(brief.includes("MARKER-第一行"), "应当摘录到文件真实内容");
		assert.ok(!brief.includes("文件不存在"), "不应出现「文件不存在」");
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("files 支持 path:行号-行号 范围，仍相对任务 cwd", () => {
	const repo = mkdtempSync(join(tmpdir(), "brief-range-"));
	try {
		writeFileSync(join(repo, "a.ts"), "l1\nl2\nl3\nl4\n");
		const brief = buildBriefing({ task: "看 a.ts 第 2-3 行", files: ["a.ts:2-3"] } as any, repo);
		assert.ok(brief.includes("l2") && brief.includes("l3"));
		assert.ok(!brief.includes("文件不存在"));
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});
