import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { captureWorktreeLeftover, leftoverNotice } from "./stale-worktree.js";

/**
 * 只**显性化**残留，不自动清理：残留可能是人手工救过的半成品，删掉不可逆。
 * 三个性质都要成立：能看见（计数）、能复查（补丁）、能给 agent 一句话说明。
 */
function repo(t: { after: (fn: () => void) => void }) {
	const root = mkdtempSync(join(tmpdir(), "stale-wt-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const wt = join(root, "wt");
	mkdirSync(wt, { recursive: true });
	for (const args of [
		["init", "-q"],
		["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-qm", "base"],
	])
		spawnSync("git", args, { cwd: wt });
	return { root, wt };
}

test("干净 worktree 不报残留（否则每次续跑都被噪音打扰）", (t) => {
	const { root, wt } = repo(t);
	assert.equal(captureWorktreeLeftover(wt, root), undefined);
});

test("有改动时导出补丁并给出可执行的说明", (t) => {
	const { root, wt } = repo(t);
	writeFileSync(join(wt, "half.ts"), "export const x = 1;\n");
	const report = captureWorktreeLeftover(wt, root);
	assert.equal(report?.count, 1);
	assert.ok(report?.patchPath);
	assert.match(readFileSync(report!.patchPath!, "utf8"), /half\.ts/, "未跟踪文件也要在清单里");
	const notice = leftoverNotice(report!).join("\n");
	assert.match(notice, /上一次运行留下的未提交改动/);
	assert.match(notice, /不要把无关残留算进你的 `changedFiles`/);
});

test("目录不存在时静默返回 undefined", () => {
	assert.equal(captureWorktreeLeftover("/nonexistent/worktree", "/tmp"), undefined);
});
