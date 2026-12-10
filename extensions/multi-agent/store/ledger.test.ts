import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import type { RunResult } from "../core/types.js";
import { appendLedger, ledgerPath, readLedger } from "./ledger.js";

/**
 * 台账是"同仓库历史结论"的唯一入口：它写坏了不报错，只表现为**下一个 agent 看不到历史**
 * （于是重复探索、重复踩坑）。这里锁三件事：路径按仓库名分文件、只记 completed+structured、
 * 尾部截断生效。
 */
function dir(t: { after: (fn: () => void) => void }): string {
	const d = mkdtempSync(join(tmpdir(), "ledger-"));
	t.after(() => rmSync(d, { recursive: true, force: true }));
	return d;
}
const run = (overrides: Partial<RunResult> = {}): RunResult =>
	({
		name: "dm-fe-impl",
		status: "completed",
		agent: "codex",
		durationMs: 61_000,
		structured: { summary: "把私信窗口的删除接口接上", changedFiles: [{ path: "src/a.ts" }], tests: "pnpm test 0" },
		...overrides,
	}) as never;

test("台账按仓库目录名分文件，不混到同一个", (t) => {
	const root = dir(t);
	const a = join(root, "repo-a");
	const b = join(root, "repo-b");
	mkdirSync(a);
	mkdirSync(b);
	assert.equal(basename(ledgerPath(a)), `${basename(a)}.md`);
	assert.notEqual(ledgerPath(a), ledgerPath(b));
});

test("只记录 completed 且有结构化结果的 run（失败/跳过不进台账）", (t) => {
	const cwd = dir(t);
	appendLedger(cwd, run());
	appendLedger(cwd, run({ status: "failed", structured: undefined }));
	appendLedger(cwd, run({ status: "completed", structured: undefined }));
	const text = readLedger(cwd);
	assert.match(text, /跨 run 台账/, "有内容时必须带说明头");
	assert.equal((text.match(/^- /gm) ?? []).length, 1, "只有一条有效记录");
	assert.match(text, /改动：src\/a\.ts/);
});

test("尾部 maxLines 截断：只回最近几条，且没有内容时返回空串", (t) => {
	const cwd = dir(t);
	assert.equal(readLedger(cwd), "", "没有台账时不许编造说明头");
	for (let i = 0; i < 5; i++) appendLedger(cwd, run({ name: `run-${i}` }));
	const text = readLedger(cwd, 6);
	assert.match(text, /run-4/, "最新的必须留下");
	assert.doesNotMatch(text, /run-0/, "超过上限的老记录该被截掉");
});

test("写失败不影响派发（目录不可写时静默返回）", (t) => {
	const cwd = join(dir(t), "nested");
	// 台账路径在 AGENT_DIR 下，这里只验证接口不抛：直接调用即可（父目录会自动创建）
	assert.doesNotThrow(() => appendLedger(cwd, run()));
});
