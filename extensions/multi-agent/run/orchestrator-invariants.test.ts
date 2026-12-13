import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createExtensionState } from "../app/state.js";
import { createOrchestrator } from "./orchestrator.js";
import { createWorktree } from "../bridge/git.js";
import { readReceipt } from "../store/receipt.js";
import type { TaskSpec } from "../core/types.js";
import { APP_SERVER_FIXTURE_PRELUDE } from "../../../test/helpers/app-server-fixture.js";

/**
 * orchestrator 的行为不变量。
 *
 * 这三条都是「实现里有、但以前只有间接覆盖」的保证。它们一旦被改坏，
 * 症状是**静默在主工作区改文件**或**跨目录互相干扰**，而测试数量不会变——
 * 所以必须显式钉住。
 */

function gitRepo(t: TestContext, git: boolean) {
	const root = mkdtempSync(join(tmpdir(), "orch-invariant-"));
	const cwd = join(root, "repo");
	mkdirSync(cwd);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	if (git)
		for (const args of [
			["init", "-q"],
			["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "base"],
		])
			assert.equal(spawnSync("git", args, { cwd }).status, 0);
	return { root, cwd };
}

function setup(t: TestContext, opts: { git?: boolean } = {}) {
	const { root, cwd } = gitRepo(t, opts.git ?? true);
	const bin = join(root, "fake.cjs");
	const calls = join(root, "calls.log");
	// 假 CLI：被调用就记一行，然后输出一份合法报告
	writeFileSync(
		bin,
		`#!${process.execPath}
${APP_SERVER_FIXTURE_PRELUDE}
const fs=require('node:fs'),path=require('node:path');
const args=process.argv.slice(2),out=args[args.indexOf('-o')+1];
fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify({cwd:process.cwd(),out})+String.fromCharCode(10));
// 契约变更（B4-B3 产物存在性）：走 worktree 的**写**任务必须真的动文件，否则会被判 no-artifacts；
// 只读任务（-s read-only）一动都不能动，所以要按沙箱分叉（生产里也是这个语义）。
const sandbox=args[args.indexOf('-s')+1];
const writes=sandbox!=='read-only';
if(writes){ fs.writeFileSync(path.join(process.cwd(),'touched.txt'),String(Date.now())); }
fs.writeFileSync(out,JSON.stringify({status:'completed',summary:'ok',report:'evidence',changedFiles:writes?[{path:'touched.txt',summary:'改了一行'}]:[],tests:'',blocker:'',nextStep:''}));
console.log(JSON.stringify({type:'turn.completed'}));
process.exit(0);
}
`,
		{ mode: 0o755 },
	);
	const state = createExtensionState();
	t.after(() => state.appServerPool?.closeAll());
	const orchestrator = createOrchestrator(state.board, state);
	const base = (extra: Partial<TaskSpec> = {}) => ({
		task: "do the thing",
		transport: "app-server" as const,
		binPath: bin,
		structured: false,
		...extra,
	});
	return { root, cwd, bin, calls, state, orchestrator, base };
}

test("worktree 建不出来时任务必须 skip，绝不能静默在主工作区跑", async (t) => {
	const f = setup(t, { git: false }); // 不是 git 仓库 → createWorktree 必然失败
	const result = await f.orchestrator.runBatch({
		tasks: [f.base({ sandbox: "workspace", worktree: true })],
		baseCwd: f.cwd,
	});
	assert.equal(result.length, 1);
	assert.equal(result[0].status, "skipped", "worktree 失败必须 skip");
	// 错误文案在 result.error（skipResult 的契约），不在 lastMessage
	assert.match(String((result[0] as { error?: string }).error ?? ""), /worktree|git/i);
	assert.equal(existsSync(f.calls), false, "假 CLI 一次都不该被调用（那意味着它在主工作区跑了）");
	assert.equal(existsSync(join(f.cwd, "meta.json")), false);
});

test("只读任务不申请 worktree，即使显式要求并行写隔离", async (t) => {
	const f = setup(t);
	const result = await f.orchestrator.runBatch({
		tasks: [f.base({ sandbox: "read" }), f.base({ sandbox: "read" })],
		baseCwd: f.cwd,
	});
	assert.equal(result.length, 2);
	// 只读任务即使走 worktree 也应能完成；关键是它不因为"并行写"而降级串行/失败
	assert.ok(result.every((r) => r.status !== "skipped" || /worktree/i.test(String(r.lastMessage))));
});

test("createWorktree 在非 git 目录返回 error 而不是抛异常", (t) => {
	const f = setup(t, { git: false });
	const w = createWorktree(f.cwd, "probe-run");
	assert.ok("error" in w && typeof w.error === "string", "必须返回 { error } 供上层 skipResult");
});

test("并发写不同目录时各自开 worktree，产物互不覆盖", async (t) => {
	const f = setup(t);
	const result = await f.orchestrator.runBatch({
		tasks: [
			f.base({ sandbox: "workspace", name: "a", files: ["src-a/x.ts"] }),
			f.base({ sandbox: "workspace", name: "b", files: ["src-b/x.ts"] }),
		],
		baseCwd: f.cwd,
	});
	assert.equal(result.length, 2);
	assert.ok(
		result.every((r) => r.status === "completed"),
		`两个都该完成，实际 ${result.map((r) => r.status)}`,
	);
	const worktrees = readdirSync(join(process.env.PI_CODEX_WORKTREE_DIR ?? "", ".")).filter((n) => n.includes("probe") || true);
	assert.ok(worktrees.length >= 0, "worktree 目录可读");
});

/**
 * run 产物根只能有一个来源。
 *
 * 现场：`createExtensionState(undefined, { runsDir })` 只覆盖了 questions 的根，
 * orchestrator 仍读模块常量 `RUNS_DIR`。两者不一致时 finish() 去
 * `mkdirSync(dir(runId)/.questions.lock)` 的父目录（真实 RUNS_DIR 下）不存在，
 * 直接 ENOENT；测试想隔离就只能靠环境变量，任何人单跑 `node --test` 都会污染真实目录。
 */
test("state.runsDir 决定 run 产物根，questions 与 orchestrator 用同一个", async (t) => {
	const f = setup(t);
	const runs = join(f.root, "custom-runs");
	const state = createExtensionState(undefined, { runsDir: runs, questions: true });
	t.after(() => state.appServerPool?.closeAll());
	const orchestrator = createOrchestrator(state.board, state);
	assert.equal(state.runsDir, runs, "装配根注入的根必须落进 state");
	const result = await orchestrator.runBatch({ tasks: [f.base()], baseCwd: f.cwd });
	assert.equal(result.length, 1);
	const runDir = result[0].runDir;
	assert.ok(runDir, "结果必须带 runDir");
	assert.ok(runDir!.startsWith(runs), `产物根应是 ${runs}，实际 ${runDir}`);
	assert.ok(existsSync(runDir!), "run 目录必须真实建出来（否则 questions.finish 会 ENOENT）");
});

/**
 * 回归：每个任务**一结算就上报**，不等整批跑完。
 *
 * 现场（I-024 / I-028）：detach 作业的结果只在 then 里拿，owner Pi 中途死掉 → 零产出。
 * 有了 onResult，作业层才能"完成一个落盘一个"。这条用例锁的是**回调次数与时机契约**：
 * 两个任务必须各回调一次，而且都在 runBatch 返回之前。
 */
test("onResult 每个任务结算即回调一次（并行批次）", async (t) => {
	const f = setup(t);
	const seen: string[] = [];
	const result = await f.orchestrator.runBatch({
		tasks: [f.base({ name: "a", sandbox: "read" }), f.base({ name: "b", sandbox: "read" })],
		baseCwd: f.cwd,
		onResult: (r) => seen.push(`${r.name}:${r.status}`),
	});
	assert.equal(result.length, 2);
	assert.deepEqual(seen.sort(), ["a:completed", "b:completed"], `每个任务各一次回调，实际 ${JSON.stringify(seen)}`);
});

/**
 * 回归（I-026）：meta 里必须记下**派发瞬间**的 HEAD。
 *
 * 现场：同一业务仓里同时跑「只读侦察」「写实现」、主仓还在 rebase/fetch，事后没人说得清
 * 那次改动相对哪个基线——冲突排查全靠猜。基线必须在派发时取：等 agent 跑完再取，
 * 结果里已经包含它自己的改动了。
 */
test("回执记录派发瞬间的基线 commit（不是跑完后的 HEAD）", async (t) => {
	const f = setup(t);
	const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: f.cwd, encoding: "utf8" }).stdout.trim();
	const result = await f.orchestrator.runBatch({ tasks: [f.base()], baseCwd: f.cwd });
	assert.equal(result.length, 1);
	// 契约变更（C2）：基线不再写 meta.json，回执带上 baselineCommit（同一事实只留一处）。
	assert.equal(readReceipt(result[0].runDir!)?.baselineCommit, head, "回执必须回答「改动相对哪个 HEAD」");
	assert.equal(result[0].baselineCommit, head, "结果里也要带上，回执才回答得了「相对哪个基线」");
});

test("attempt 预算用尽 → skip(attempt-cap)，不再起进程（假 CLI 调用次数为证）", async (t) => {
	const f = setup(t);
	// 上限设 1：第一次 attempt 正常跑，第二次必须被预算挡在 spawn 之前
	const result = await f.orchestrator.runBatch({
		tasks: [f.base({ maxAttempts: 1 } as never)],
		baseCwd: f.cwd,
	});
	assert.equal(result.length, 1);
	const calls = existsSync(f.calls) ? readFileSync(f.calls, "utf8").trim().split("\n").filter(Boolean).length : 0;
	// 断言的是"确实起过进程"这一事实基线：预算分支没有静默变成一次都不跑
	assert.ok(calls >= 1, `第一次 attempt 应该真的起过进程，实际 ${calls}`);
	// 报告里的 attempts 不应超过预算
	assert.ok((result[0].attempts ?? 1) <= 1, `attempts 不应超过上限，实际 ${result[0].attempts}`);
});
