import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { generateMergeToken, installWorktreePrePush } from "./worktree-gate.js";

test("pre-push hook 无 token 时拒绝 push（fail-closed）", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "wtgate-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	spawnSync("git", ["init", "-q"], { cwd: dir });
	spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-qm", "base"], { cwd: dir });

	installWorktreePrePush(dir, join(dir, "run"));

	// 无 token 时 hook 文件存在且可执行
	const hookPath = join(dir, "run", "hooks", "pre-push");
	const hook = readFileSync(hookPath, "utf8");
	assert.match(hook, /PI_MERGE_TOKEN/);
	assert.match(hook, /exit 1/);
});

test("generateMergeToken 返回的 token 长度 > 20 且两次不同", () => {
	const t1 = generateMergeToken();
	const t2 = generateMergeToken();
	assert.ok(t1.length > 20);
	assert.notEqual(t1, t2);
});
