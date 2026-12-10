/**
 * 回归：失败/中断的 run 也要有"动了哪些文件"（I-033）。
 *
 * 现场：qoder 后台任务因 `max_turns` 失败，半成品文件已经写进工作区，而回执里**没有任何改动清单**——
 * 用户既不知道该不该回滚，也不知道合并时看哪些文件。agent 自报（`changedFiles`）在失败路径上经常缺失，
 * 所以结算时用工作区变化（git status，含未跟踪文件）兜一层，并标明"未自报"。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { readWorkspaceChanges } from "../../extensions/multi-agent/store/workspace-changes.js";

test("兜底清单会标出未跟踪的新文件（半成品的主要形态）", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pma-fail-files-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	spawnSync("git", ["init", "-q"], { cwd: dir });
	spawnSync("git", ["config", "user.email", "t@t"], { cwd: dir });
	spawnSync("git", ["config", "user.name", "t"], { cwd: dir });
	writeFileSync(join(dir, "base.txt"), "a\n");
	spawnSync("git", ["add", "."], { cwd: dir });
	spawnSync("git", ["commit", "-qm", "init"], { cwd: dir });
	writeFileSync(join(dir, "half-done.ts"), "// 只写了一半\n");
	const changes = readWorkspaceChanges(dir);
	assert.deepEqual(
		changes.map((c) => [c.path, c.state]),
		[["half-done.ts", "??"]],
		"必须能看见未跟踪的新文件，且状态可区分",
	);
});
