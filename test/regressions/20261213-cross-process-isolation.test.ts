/**
 * 回归（G13 验收场景，集成）：另一个 Pi 正在同仓库写时，本实例的**单任务**写派发必须自动隔离。
 *
 * 现场：`writers` 只数本批任务 → 两个 Pi 各派 1 个写任务时双方都算出 1、都不开 worktree，
 * 同一个 cwd 上互相覆盖。修法把"别的进程正在写"（在场标记）算进竞争面；这里用真形态验证：
 * 冒充外来写者 → 派发结果必须带 worktree，且改动落在 worktree 里、主工作区干净。
 *
 * 为什么必须是集成用例：`decideIsolation` 的单测只能证明"判据算对了"，
 * 证明不了"编排层真的拿它开了 worktree"（单任务分支曾经整段绕过协商——这就是本用例要钉的坑）。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createExtensionState } from "../../extensions/multi-agent/app/state.js";
import { createOrchestrator } from "../../extensions/multi-agent/run/orchestrator.js";
import { agentDir } from "../../extensions/multi-agent/core/config.js";
import { repositoryKey } from "../../extensions/multi-agent/core/sys.js";
import { APP_SERVER_FIXTURE_PRELUDE } from "../helpers/app-server-fixture.js";

function setup(context: { after: (fn: () => void) => void }) {
	const root = mkdtempSync(join(tmpdir(), "g13-int-"));
	const cwd = join(root, "repo");
	spawnSync("mkdir", ["-p", cwd]);
	context.after(() => rmSync(root, { recursive: true, force: true }));
	for (const args of [
		["init", "-q"],
		["-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base"],
	])
		assert.equal(spawnSync("git", args, { cwd }).status, 0);
	const bin = join(root, "fake.cjs");
	// 假 app-server CLI：真的写一个文件（实现类任务的真形态），再交报告。
	writeFileSync(
		bin,
		`#!${process.execPath}\n${APP_SERVER_FIXTURE_PRELUDE}\nconst fs=require('node:fs'); const args=process.argv.slice(2); const out=args[args.indexOf('-o')+1];
fs.writeFileSync('touched.txt','x');
fs.writeFileSync(out,JSON.stringify({status:'completed',summary:'ok',report:'evidence',changedFiles:[{path:'touched.txt',summary:'写了'}],tests:'',blocker:'',nextStep:''}));
console.log(JSON.stringify({type:'turn.completed'}));
}
`,
		{ mode: 0o755 },
	);
	const state = createExtensionState();
	context.after(() => state.appServerPool?.closeAll());
	return { cwd, bin, state };
}

test("外来写者在场：单任务写派发开 worktree，改动不落主工作区", async (t) => {
	const { cwd, bin, state } = setup(t);
	// 冒充"另一个 Pi 进程"：直接写 presence.ts 文档化的落盘格式
	// （`<agentDir>/active-writers/<sha16(repoKey)>/<pid>-<runId>.json`）。
	// 不用 announceWriter 是因为它把 pid 固定成当前进程，而 foreignWriters 会跳过自己的 pid——
	// 那正好会把这条用例变成"永远没人竞争"（第一次就踩了）。
	const dir = join(agentDir(), "active-writers", createHash("sha256").update(repositoryKey(cwd)).digest("hex").slice(0, 16));
	mkdirSync(dir, { recursive: true });
	const marker = join(dir, "999999-other-pi-run.json");
	writeFileSync(marker, JSON.stringify({ pid: 999999, runId: "other-pi-run", hostname: "other-host", at: Date.now() }));
	t.after(() => rmSync(marker, { force: true }));
	try {
		const [result] = await createOrchestrator(state.board, state).runBatch({
			task: { task: "写一行", sandbox: "workspace", transport: "app-server", binPath: bin },
			baseCwd: cwd,
		});
		assert.equal(result.status, "completed", `实际：${result.status} ${result.error ?? ""}`);
		assert.ok(result.worktree, "有外来写者时必须开 worktree");
		assert.equal(existsSync(join(cwd, "touched.txt")), false, "主工作区不许被写（隔离的全部意义）");
		assert.equal(existsSync(join(result.worktree!, "touched.txt")), true, "改动应该落在 worktree 里");
	} finally {
		rmSync(marker, { force: true });
	}
});

test("反向：没人竞争时单任务写派发不多开 worktree（隔离有成本）", async (t) => {
	const { cwd, bin, state } = setup(t);
	const [result] = await createOrchestrator(state.board, state).runBatch({
		task: { task: "写一行", sandbox: "workspace", transport: "app-server", binPath: bin },
		baseCwd: cwd,
	});
	assert.equal(result.worktree, undefined);
	assert.equal(existsSync(join(cwd, "touched.txt")), true, "没隔离时直接在主工作区写");
});
