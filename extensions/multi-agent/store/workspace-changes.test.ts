import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { readWorkspaceChanges } from "./workspace-changes.js";

/**
 * 兜底清单的三个性质：能看见新增文件（未跟踪）、能看见改动、非仓库不炸。
 * 第三条最重要：这个函数在结算路径上，任何异常都会把"任务本身的结论"变成"工具挂了"。
 */
test("采集工作区变化：改动 + 未跟踪都能看到", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "ws-changes-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	spawnSync("git", ["init", "-q"], { cwd: dir });
	spawnSync("git", ["config", "user.email", "t@t"], { cwd: dir });
	spawnSync("git", ["config", "user.name", "t"], { cwd: dir });
	writeFileSync(join(dir, "tracked.txt"), "a\n");
	spawnSync("git", ["add", "."], { cwd: dir });
	spawnSync("git", ["commit", "-qm", "init"], { cwd: dir });
	writeFileSync(join(dir, "tracked.txt"), "b\n");
	mkdirSync(join(dir, "sub"));
	writeFileSync(join(dir, "sub", "new.txt"), "x\n");
	const changes = readWorkspaceChanges(dir);
	assert.ok(changes.some((c) => c.path === "tracked.txt"));
	assert.ok(
		changes.some((c) => c.path === "sub/new.txt" && c.state === "??"),
		"未跟踪文件必须出现（半成品多半是新增）",
	);
});

test("不是 git 仓库时返回空数组，不抛错", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "ws-nogit-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	assert.deepEqual(readWorkspaceChanges(dir), []);
});
