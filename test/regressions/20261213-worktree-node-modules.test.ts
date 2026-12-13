/**
 * 回归（2026-12-13 实测两次）：新 worktree 必须能直接用主仓库的依赖。
 *
 * 现场：worktree 是干净 checkout，`node_modules` 被 gitignore → 被派进去的 agent 跑不了
 * `tsc`/测试，一次派发卡 100+ 秒后只交 partial（"验证未运行：tsc 不存在"），另一次先花 2 分钟
 * `pnpm install`。依赖是同一份只读环境，建 worktree 时就软链过去。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("建 worktree 后 node_modules 可解析（软链到主仓库），且不进入补丁", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "wt-deps-"));
	const repo = join(root, "repo");
	mkdirSync(repo, { recursive: true });
	t.after(() => rmSync(root, { recursive: true, force: true }));
	for (const args of [
		["init", "-q"],
		["-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base"],
	])
		assert.equal(spawnSync("git", args, { cwd: repo }).status, 0);
	// 主仓库有依赖（真实形态：装过 pnpm）
	mkdirSync(join(repo, "node_modules", "typescript"), { recursive: true });
	writeFileSync(join(repo, "node_modules", "typescript", "package.json"), "{}");
	// .gitignore 忽略它（与真实仓库一致）
	writeFileSync(join(repo, ".gitignore"), "node_modules\n");
	spawnSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "add", "-A"], { cwd: repo });
	spawnSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-qm", "ignore"], { cwd: repo });

	const { createWorktree } = await import("../../extensions/multi-agent/bridge/git.js");
	const created = createWorktree(repo, `probe-${Date.now()}`);
	t.after(() => {
		if (created.path) spawnSync("git", ["worktree", "remove", "--force", created.path], { cwd: repo });
	});
	assert.ok(created.path, `worktree 应当创建成功：${created.error}`);
	assert.ok(existsSync(join(created.path!, "node_modules", "typescript", "package.json")), "依赖必须可解析");
	// 反向：软链不进 git 状态（补丁里不该出现 node_modules）
	const status = spawnSync("git", ["status", "--porcelain"], { cwd: created.path!, encoding: "utf8" }).stdout.trim();
	assert.equal(status, "", `worktree 应保持干净：${status}`);
	assert.equal(readlinkSync(join(created.path!, "node_modules")), join(repo, "node_modules"), "应是指向主仓库的软链");
});
