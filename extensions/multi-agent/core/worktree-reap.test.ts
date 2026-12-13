import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectWorktrees, reapCleanWorktrees } from "./worktree-reap.js";

/** 造一个真仓库 + 真 worktree：回收逻辑依赖 git 的真实输出，模拟不足以证明行为。 */
function fixture() {
	const root = mkdtempSync(join(tmpdir(), "wt-reap-"));
	const repo = join(root, "repo");
	const worktreeDir = join(root, "worktrees");
	const runsDir = join(root, "runs");
	mkdirSync(repo, { recursive: true });
	mkdirSync(worktreeDir, { recursive: true });
	mkdirSync(runsDir, { recursive: true });
	const git = (args: string[], cwd = repo) => spawnSync("git", args, { cwd, encoding: "utf8" });
	git(["init", "-q"]);
	git(["config", "user.email", "t@example.com"]);
	git(["config", "user.name", "t"]);
	writeFileSync(join(repo, "a.txt"), "1\n");
	git(["add", "."]);
	git(["commit", "-qm", "init"]);
	const addWorktree = (name: string) => {
		const path = join(worktreeDir, name);
		git(["worktree", "add", "--detach", path, "HEAD"]);
		return path;
	};
	const finishRun = (name: string, status = "done") => {
		const dir = join(runsDir, `${name}-sample`);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "receipt.json"), JSON.stringify({ status }));
	};
	return { root, repo, worktreeDir, runsDir, addWorktree, finishRun, done: () => rmSync(root, { recursive: true, force: true }) };
}

test("无改动、run 已结束的 worktree 会被回收", () => {
	const f = fixture();
	try {
		const path = f.addWorktree("run-clean");
		f.finishRun("run-clean");
		const before = inspectWorktrees({ worktreeDir: f.worktreeDir, runsDir: f.runsDir, repoCwd: f.repo });
		assert.equal(before[0].state, "safe");
		const result = reapCleanWorktrees({ worktreeDir: f.worktreeDir, runsDir: f.runsDir, repoCwd: f.repo });
		assert.deepEqual(result.removed, [path]);
		assert.equal(existsSync(path), false);
	} finally {
		f.done();
	}
});

test("有未提交改动的 worktree 一律保留（不能吞掉别人的产物）", () => {
	const f = fixture();
	try {
		const path = f.addWorktree("run-dirty");
		f.finishRun("run-dirty");
		writeFileSync(join(path, "b.txt"), "new\n");
		const result = reapCleanWorktrees({ worktreeDir: f.worktreeDir, runsDir: f.runsDir, repoCwd: f.repo });
		assert.deepEqual(result.removed, []);
		assert.equal(result.kept[0].state, "dirty");
		assert.equal(existsSync(path), true);
	} finally {
		f.done();
	}
});

test("run 还没有终态回执（可能仍在写）时不动", () => {
	const f = fixture();
	try {
		const path = f.addWorktree("run-live");
		// 故意不写 receipt：等价于"任务还在跑"
		const result = reapCleanWorktrees({ worktreeDir: f.worktreeDir, runsDir: f.runsDir, repoCwd: f.repo });
		assert.deepEqual(result.removed, []);
		assert.equal(result.kept[0].state, "running");
		assert.equal(existsSync(path), true);
	} finally {
		f.done();
	}
});

test("dryRun 只报不删", () => {
	const f = fixture();
	try {
		const path = f.addWorktree("run-dry");
		f.finishRun("run-dry");
		const result = reapCleanWorktrees({ worktreeDir: f.worktreeDir, runsDir: f.runsDir, repoCwd: f.repo, dryRun: true });
		assert.deepEqual(result.removed, []);
		assert.equal(existsSync(path), true);
	} finally {
		f.done();
	}
});

test("副本有改动、但内容已在主仓库 → 判为 merged；默认**不删**，显式 includeMerged 才删", () => {
	const f = fixture();
	try {
		const path = f.addWorktree("run-merged");
		f.finishRun("run-merged");
		// 副本里加一行，同时主仓库也加上同样内容并提交 = 产物已经合并
		writeFileSync(join(path, "a.txt"), "1\n2\n");
		writeFileSync(join(f.repo, "a.txt"), "1\n2\n");
		spawnSync("git", ["commit", "-aqm", "merge copy"], { cwd: f.repo });
		const entries = inspectWorktrees({ worktreeDir: f.worktreeDir, runsDir: f.runsDir, repoCwd: f.repo });
		assert.equal(entries[0].state, "merged");
		// 契约变更（评审 set4 high）：`/agent cleanup` 的文案把 merged 列在「需人工判断」里，
		// 而默认删除范围原本包含 merged —— 承诺与实际不一致，会静默删掉还没提交的改动。
		// 现在默认只删 safe；merged 必须显式 includeMerged。
		const conservative = reapCleanWorktrees({ worktreeDir: f.worktreeDir, runsDir: f.runsDir, repoCwd: f.repo });
		assert.deepEqual(conservative.removed, [], "默认不许删 merged");
		assert.equal(existsSync(path), true, "merged 副本要保留，等人判断");
		const forced = reapCleanWorktrees({
			worktreeDir: f.worktreeDir,
			runsDir: f.runsDir,
			repoCwd: f.repo,
			includeMerged: true,
		});
		assert.deepEqual(forced.removed, [path]);
	} finally {
		f.done();
	}
});

test("副本改动还没进主仓库 → 绝不能删", () => {
	const f = fixture();
	try {
		const path = f.addWorktree("run-unmerged");
		f.finishRun("run-unmerged");
		writeFileSync(join(path, "a.txt"), "1\n999\n");
		const result = reapCleanWorktrees({ worktreeDir: f.worktreeDir, runsDir: f.runsDir, repoCwd: f.repo });
		assert.deepEqual(result.removed, []);
		assert.equal(result.kept[0].state, "dirty");
		assert.equal(existsSync(path), true);
	} finally {
		f.done();
	}
});

test("副本里有独立提交 + 同名文件与主仓库同内容 → 绝不判 merged（评审复现的误删场景）", () => {
	const f = fixture();
	try {
		const path = f.addWorktree("run-commit");
		f.finishRun("run-commit");
		// 副本里提交一个产物文件
		writeFileSync(join(path, "deliverable.txt"), "重要产物\n");
		spawnSync("git", ["add", "."], { cwd: path });
		spawnSync("git", ["commit", "-qm", "deliverable"], { cwd: path });
		// 再改一个文件，使其内容与主仓库完全一致（旧实现会因此反向 apply 通过并误删）
		writeFileSync(join(path, "a.txt"), "1\n");
		writeFileSync(join(f.repo, "a.txt"), "1\n");
		const entries = inspectWorktrees({ worktreeDir: f.worktreeDir, runsDir: f.runsDir, repoCwd: f.repo });
		assert.equal(entries[0].state, "committed");
		const result = reapCleanWorktrees({ worktreeDir: f.worktreeDir, runsDir: f.runsDir, repoCwd: f.repo });
		assert.deepEqual(result.removed, []);
		assert.equal(existsSync(join(path, "deliverable.txt")), true);
	} finally {
		f.done();
	}
});

test("别的仓库的 worktree 在共用目录里也不会被本仓库删掉", () => {
	const f = fixture();
	const other = mkdtempSync(join(tmpdir(), "wt-other-"));
	try {
		const git = (args: string[], cwd: string) => spawnSync("git", args, { cwd, encoding: "utf8" });
		git(["init", "-q"], other);
		git(["config", "user.email", "t@example.com"], other);
		git(["config", "user.name", "t"], other);
		writeFileSync(join(other, "x.txt"), "x\n");
		git(["add", "."], other);
		git(["commit", "-qm", "init"], other);
		const foreign = join(f.worktreeDir, "foreign-run");
		git(["worktree", "add", "--detach", foreign, "HEAD"], other);
		f.finishRun("foreign-run");
		const result = reapCleanWorktrees({ worktreeDir: f.worktreeDir, runsDir: f.runsDir, repoCwd: f.repo });
		assert.deepEqual(result.removed, [], "不是本仓库登记的副本，一律不动");
		assert.equal(existsSync(join(foreign, "x.txt")), true);
	} finally {
		f.done();
		rmSync(other, { recursive: true, force: true });
	}
});
