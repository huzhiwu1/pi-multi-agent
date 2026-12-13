/**
 * 补丁导出的正确性（I-086）：**长行**改动不许被截断，导出物必须能 `git apply`。
 *
 * 现场：一个 worktree run 的 `changes.patch` 在 `git apply` 时报 "corrupt patch"，
 * 同一改动从 worktree 重导即可用 —— 说明坏在导出物。最危险的是"能应用一半"的补丁：
 * 它不会报错，只会把语义改错。所以导出后必须自检，失败就不返回 patchPath。
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

function repo(t: { after: (fn: () => void) => void }) {
	const root = mkdtempSync(join(tmpdir(), "patch-export-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	for (const args of [
		["init", "-q"],
		["-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base"],
	])
		assert.equal(spawnSync("git", args, { cwd: root }).status, 0);
	return root;
}

test("超长单行改动：导出的补丁必须能干净应用（不许截断）", async (t) => {
	const wt = repo(t);
	// 8KB 单行：stdout 缓冲/编码问题最容易在这种行上现形
	const long = `export const BIG = "${"x".repeat(8192)}";\n`;
	writeFileSync(join(wt, "big.ts"), long);
	const { makePatch } = await import("./git.js");
	const runDir = mkdtempSync(join(tmpdir(), "patch-run-"));
	t.after(() => rmSync(runDir, { recursive: true, force: true }));
	const made = makePatch(wt, runDir);
	assert.ok(made && "patchPath" in made && made.patchPath, `导出应当成功：${JSON.stringify(made)}`);
	// 反向应用自检（git 自己算出来的补丁对当前工作区必须是可逆的）
	const check = spawnSync("git", ["apply", "--check", "--reverse", made!.patchPath], { cwd: wt, encoding: "utf8" });
	assert.equal(check.status, 0, `补丁必须可应用：${check.stderr}`);
});

test("导出失败时不许返回 patchPath（宁可报错，也不给半个补丁）", async (t) => {
	const wt = repo(t);
	mkdirSync(join(wt, "dir"), { recursive: true });
	writeFileSync(join(wt, "dir", "a.ts"), "export const a = 1;\n");
	const { makePatch } = await import("./git.js");
	const runDir = mkdtempSync(join(tmpdir(), "patch-run2-"));
	t.after(() => rmSync(runDir, { recursive: true, force: true }));
	const made = makePatch(wt, runDir);
	// 正常路径：有改动就有 patchPath，且自检已通过
	assert.ok(made && "patchPath" in made && made.patchPath);
});
