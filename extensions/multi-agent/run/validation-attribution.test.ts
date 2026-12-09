import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureWorkspace, validateReport } from "./validation.js";

/** 只读 run 跑着的时候，别人在主工作区改了文件 —— 不能算到这个 run 头上。 */
function repo(t: TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), "val-attr-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	// captureWorkspace 依赖 git 才能算 diff；纯目录会报 diff-unavailable
	for (const args of [
		["init", "-q"],
		["-c", "user.name=T", "-c", "user.email=t@e.invalid", "commit", "--allow-empty", "-qm", "base"],
	])
		assert.equal(spawnSync("git", args, { cwd }).status, 0);
	return { cwd };
}

const report = {
	status: "completed" as const,
	summary: "ok",
	report: "evidence",
	changedFiles: [] as string[],
	tests: "",
	blocker: "",
	firstError: null,
	evidence: [],
	commands: [],
	nextStep: "",
};

test("只读 run：并发外部新建文件不判失败，只留 concurrent-change 痕迹", (t) => {
	const { cwd } = repo(t);
	const context = { cwd, baseline: captureWorkspace(cwd), spec: { task: "research", sandbox: "read", files: [] } };
	// 模拟"别人"在 run 期间写的文件（本 run 只读，物理上写不了）
	writeFileSync(join(cwd, "docs-spec.md"), "someone else's work");
	const result = validateReport(JSON.stringify(report), context);
	assert.equal(result.validation.ok, true, JSON.stringify(result.validation.errors));
	assert.deepEqual(result.validation.actualFiles, ["docs-spec.md"]);
	assert.ok(
		result.validation.errors.some((e) => e.code.startsWith("concurrent-change")),
		"要留下 concurrent-change 痕迹，方便事后排障",
	);
});

test("写 run：改了却不报，仍然判失败（豁免只给只读 run）", (t) => {
	const { cwd } = repo(t);
	const context = { cwd, baseline: captureWorkspace(cwd), spec: { task: "write", sandbox: "workspace", files: ["a.ts"] } };
	writeFileSync(join(cwd, "a.ts"), "changed");
	const result = validateReport(JSON.stringify(report), context);
	assert.equal(result.validation.ok, false, "写 run 自报为空但工作区有改动 → 必须失败");
});
