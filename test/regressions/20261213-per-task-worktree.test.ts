/**
 * 回归（I-084）：`tasks[]` 每一项的 `worktree: true` 必须真的生效。
 *
 * 现场：schema 的 `tasks.items` 分支里没有 `worktree` → 参数被裁掉 → 三个"并行写"任务
 * 全在主工作区跑，宿主提交后两个 run 判 base-drift。这条用例从**入参 schema** 一直锁到
 * **真派发**：三个写任务 → 每个 receipt 都带 worktree、主工作区 `git status` 干净。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createExtensionState } from "../../extensions/multi-agent/app/state.js";
import { createOrchestrator } from "../../extensions/multi-agent/run/orchestrator.js";
import { delegateDefinition } from "../../extensions/multi-agent/ui/delegate-schema.js";
import { APP_SERVER_FIXTURE_PRELUDE } from "../helpers/app-server-fixture.js";

test("schema：安全相关入参在顶层 / tasks 项 / chain 步三处都在（防止再次被裁剪）", () => {
	// TypeBox 的 Optional 是包装层：数组项的字段在 `.items.properties`，不在 `.properties`。
	type Node = { properties?: Record<string, unknown>; items?: { properties?: Record<string, unknown> } };
	const params = delegateDefinition().parameters.properties as unknown as Record<string, Node>;
	const itemProps = params.tasks?.items?.properties ?? {};
	const stepProps = params.chain?.items?.properties ?? {};
	// 只锁**与隔离/验收有关**的字段：这三个在顶层、tasks 项、chain 步都必须存在，
	// 少一个就会被框架静默裁剪（I-084 就是这样丢掉了 item 级的 worktree）。
	for (const key of ["worktree", "sandbox", "verify"]) {
		assert.ok(key in params, `顶层缺 ${key}`);
		assert.ok(key in itemProps, `tasks[] 项缺 ${key}（会被静默裁剪）`);
		assert.ok(key in stepProps, `chain 步缺 ${key}（会被静默裁剪）`);
	}
});

test("真派发：三个写任务各自拿到 worktree，主工作区保持干净", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "per-task-wt-"));
	const cwd = join(root, "repo");
	spawnSync("mkdir", ["-p", cwd]);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	for (const args of [
		["init", "-q"],
		["-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base"],
	])
		assert.equal(spawnSync("git", args, { cwd }).status, 0);
	const bin = join(root, "fake.cjs");
	writeFileSync(
		bin,
		`#!${process.execPath}\n${APP_SERVER_FIXTURE_PRELUDE}\nconst fs=require('node:fs'); const args=process.argv.slice(2); const out=args[args.indexOf('-o')+1];
fs.writeFileSync('touched.txt',String(Date.now()));
fs.writeFileSync(out,JSON.stringify({status:'completed',summary:'ok',report:'evidence',changedFiles:[{path:'touched.txt',summary:'写'}],tests:'',blocker:'',nextStep:''}));
console.log(JSON.stringify({type:'turn.completed'}));
}
`,
		{ mode: 0o755 },
	);
	const state = createExtensionState();
	t.after(() => state.appServerPool?.closeAll());
	const base = { transport: "app-server" as const, binPath: bin, sandbox: "workspace" as const, worktree: true };
	const results = await createOrchestrator(state.board, state).runBatch({
		tasks: [
			{ ...base, name: "a", task: "改 a" },
			{ ...base, name: "b", task: "改 b" },
			{ ...base, name: "c", task: "改 c" },
		],
		baseCwd: cwd,
	});
	assert.equal(results.length, 3);
	for (const result of results) {
		assert.equal(result.status, "completed", `${result.name}: ${result.status} ${result.error ?? ""}`);
		assert.ok(result.worktree, `${result.name} 必须拿到 worktree（声明了却没生效就是 I-084）`);
		// 证据在回执的 `evidence.worktree`（顶层是结果摘要，不是证据层）
		const receipt = JSON.parse(readFileSync(join(result.runDir!, "receipt.json"), "utf8"));
		assert.ok(receipt.evidence?.worktree, `${result.name} 的回执 evidence 里也要有 worktree`);
	}
	// 主工作区不许被写：三个任务都该在自己的副本里写 touched.txt
	const status = spawnSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8" }).stdout.trim();
	assert.equal(status, "", `主工作区必须干净，实际：${status}`);
});
