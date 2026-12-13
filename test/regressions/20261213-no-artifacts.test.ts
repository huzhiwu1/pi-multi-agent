/**
 * 回归（B4-B3 产物存在性）：**completed ≠ 干完了**。
 *
 * 去硬 schema 之后没有形状门槛，最后一道诚实性判据必须落在"盘上到底有没有东西"：
 * 一个声明要走 worktree 的写任务报 completed，却既无实际改动也无补丁 —— 那种任务零改动一定是错的
 * （合并门也会判"worktree 里没改动"），不拦就等于把"没干活"记成成功。
 *
 * 反向断言同样重要：**只读任务、planOnly 任务不许被这条判死**——它们的交付物本来就是文本，
 * 一刀切"零改动即失败"会把绝大多数正常派发判死（实测第一次实现时红了 14 条用例）。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { captureWorkspace, validateReport } from "../../extensions/multi-agent/run/validation.js";

function repo(context: { after: (fn: () => void) => void }): string {
	const dir = mkdtempSync(join(tmpdir(), "no-artifacts-"));
	context.after(() => rmSync(dir, { recursive: true, force: true }));
	spawnSync("git", ["init", "-q"], { cwd: dir });
	spawnSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base"], {
		cwd: dir,
	});
	return dir;
}

const report = JSON.stringify({ status: "completed", summary: "ok", report: "evidence", changedFiles: [], tests: "" });

function check(cwd: string, spec: Record<string, unknown>) {
	return validateReport(report, { cwd, baseline: captureWorkspace(cwd), spec: spec as never });
}

test("声明走 worktree 的写任务：零改动报 completed → 判失败并给可操作的下一步", (t) => {
	const cwd = repo(t);
	const { validation } = check(cwd, { task: "改代码", sandbox: "workspace", worktree: true });
	assert.equal(validation.ok, false);
	const error = validation.errors.find((item) => item.code === "no-artifacts");
	assert.ok(error, `必须报 no-artifacts，实际：${JSON.stringify(validation.errors)}`);
	assert.match(error!.message, /sandbox:"read"|planOnly/, "文案要给出合法的重派方式");
});

test("反向：只读任务零改动照旧通过（交付物就是文本）", (t) => {
	const cwd = repo(t);
	const { validation } = check(cwd, { task: "只读检查", sandbox: "read", worktree: true });
	assert.equal(validation.ok, true, JSON.stringify(validation.errors));
	assert.equal(
		validation.errors.some((item) => item.code === "no-artifacts"),
		false,
	);
});

test("反向：planOnly（计划任务）零改动照旧通过——它按设计不改文件", (t) => {
	const cwd = repo(t);
	const { validation } = check(cwd, { task: "出计划", sandbox: "workspace", planOnly: true, worktree: true });
	assert.equal(validation.ok, true, JSON.stringify(validation.errors));
});
