/**
 * 回归：meta.json 退役最后一段（C2）——派发/结算之后**没有 meta.json 也能恢复全部证据**。
 *
 * 锁住三条契约：
 * 1. 一次真实派发结束后，run 目录里不存在 `meta.json`（它已没有写者；再出现就意味着有人把
 *    平行字段表写回来了——原则 4）；
 * 2. 恢复视图要的证据（名称、时长、命令、状态、会话 id）分别能从回执与 `attempt.json` 读回来，
 *    不需要任何"以前写在 meta 里"的字段；
 * 3. 提前结算（spawn 前被拒）的 run 也走同一条路：身份落 attempt.json、结论落回执。
 *
 * 为什么必须真派发：C2 删掉的是派发路径上的 19 处写端，只测函数会让"某处又写回去了"从缝里漏过。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createExtensionState } from "../../extensions/multi-agent/app/state.js";
import { createOrchestrator } from "../../extensions/multi-agent/run/orchestrator.js";
import { readIdentity } from "../../extensions/multi-agent/core/run-identity.js";
import { recordSkippedReceipt, readReceipt } from "../../extensions/multi-agent/store/receipt.js";
import { createRunRecovery } from "../../extensions/multi-agent/store/runs.js";
import type { Job, RunResult } from "../../extensions/multi-agent/core/types.js";
import { APP_SERVER_FIXTURE_PRELUDE } from "../helpers/app-server-fixture.js";

const report = JSON.stringify({
	status: "completed",
	summary: "meta 退役收口",
	report: "证据都在回执里",
	changedFiles: [],
	tests: "fixture verification passed",
	blocker: "",
	nextStep: "",
	firstError: null,
	evidence: [],
	commands: [],
});

function gitRepo(context: TestContext, prefix: string): string {
	const directory = mkdtempSync(join(tmpdir(), prefix));
	context.after(() => rmSync(directory, { recursive: true, force: true }));
	for (const args of [
		["init", "-q"],
		["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "base"],
	]) {
		const result = spawnSync("git", args, { cwd: directory, encoding: "utf8" });
		assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
	}
	return directory;
}

function fakeCli(directory: string): string {
	const binPath = join(directory, "fake-codex");
	writeFileSync(
		binPath,
		`#!${process.execPath}\n${APP_SERVER_FIXTURE_PRELUDE}
console.log(JSON.stringify({type:"item.completed", item:{id:"c2-tool", type:"command_execution", command:"node scripts/quick-check.mjs"}}));
console.log(JSON.stringify({type:"item.completed", item:{type:"message", role:"assistant", content:[{type:"text", text:${JSON.stringify(report)}}]}}));
console.log(JSON.stringify({type:"turn.completed", usage:{input_tokens:12, output_tokens:3}}));
}
`,
		{ mode: 0o755 },
	);
	chmodSync(binPath, 0o755);
	return binPath;
}

function fixtureCodexHome(context: TestContext, directory: string): void {
	const previous = process.env.CODEX_HOME;
	const codexHome = join(directory, "codex-home");
	mkdirSync(codexHome, { recursive: true });
	writeFileSync(join(codexHome, "auth.json"), "{}");
	process.env.CODEX_HOME = codexHome;
	context.after(() => {
		if (previous === undefined) delete process.env.CODEX_HOME;
		else process.env.CODEX_HOME = previous;
	});
}

test("派发结束后没有 meta.json，证据全部从回执与 attempt.json 恢复", async (context) => {
	const directory = gitRepo(context, "meta-retire-c2-");
	fixtureCodexHome(context, directory);
	const runsDir = join(directory, "runs");
	const jobsRoot = join(directory, "codex-jobs");
	const state = createExtensionState(undefined, { runsDir, questions: false });
	context.after(() => state.appServerPool?.closeAll());
	const [result] = await createOrchestrator(state.board, state).runBatch({
		task: { task: "meta 退役 C2 契约", transport: "app-server", sandbox: "read", binPath: fakeCli(directory), structured: false },
		baseCwd: directory,
		jobId: "c2-job",
	});
	state.appServerPool?.closeAll();
	assert.equal(result.status, "completed", result.error);

	// 契约 1：meta.json 一个都不许出现（写者已全部删除）
	const files = readdirSync(result.runDir);
	assert.ok(!files.includes("meta.json"), `run 目录里不该再有 meta.json，实际：${files.join(",")}`);

	// 契约 2：会话 id 在身份文件里（codex 是结算时才知道 threadId，原先记在 meta）
	assert.equal(readIdentity(result.runDir)?.threadId, result.threadId, "续跑只认 attempt.json");

	// 对账：发起 1 次派发 ⇒ 磁盘上 1 条回执（失败也算，这里成功）
	const receipt = readReceipt(result.runDir);
	assert.ok(receipt, "一次派发必须落下一条回执");
	assert.equal(receipt.runId, result.id);
	assert.equal(receipt.evidence?.name, result.name);
	assert.equal(receipt.durationMs, result.durationMs);
	assert.ok(
		receipt.commands.some((entry) => entry.command.includes("c2-tool")),
		`命令证据必须进回执（原先只有 meta.commands 有），实际：${JSON.stringify(receipt.commands)}`,
	);
	assert.deepEqual(receipt.evidence?.usage, result.usage, "用量证据只能靠回执回答");

	// 契约 3：恢复视图不需要 meta——归属来自 attempt.json 的 jobId，状态来自日志/身份投影
	const jobs = new Map<string, Job>();
	createRunRecovery(runsDir, jobsRoot, undefined, new Map()).refresh(jobs);
	const recovered = jobs.get("c2-job");
	assert.ok(recovered, "作业归属必须能重建（attempt.json 带 jobId）");
	assert.equal(recovered.results.length, 1);
	assert.equal(recovered.results[0].name, receipt.evidence?.name, "名称来自回执证据，不是 meta");
	assert.equal(recovered.results[0].status, "completed");
	assert.deepEqual(recovered.results[0].usage, result.usage);
});

test("提前结算（spawn 前被拒）：只写 attempt.json + 回执，同样不碰 meta.json", (context) => {
	const runsDir = mkdtempSync(join(tmpdir(), "meta-retire-c2-skipped-"));
	context.after(() => rmSync(runsDir, { recursive: true, force: true }));
	const skipped = {
		id: "skipped-run",
		name: "skipped",
		status: "skipped",
		runDir: "",
		threadId: "th-skipped",
		error: "Blocked before spawn",
		exitCode: null,
		durationMs: 0,
		usage: { input: 0, cached: 0, output: 0, reasoning: 0 },
		commands: [],
		messages: [],
		lastMessage: "",
		truncated: false,
	} as unknown as RunResult;
	const persisted = recordSkippedReceipt(skipped, runsDir);
	assert.notEqual(persisted.runDir, "", "跳过也要落一条可追溯的 run");
	const files = readdirSync(persisted.runDir);
	assert.ok(!files.includes("meta.json"), `跳过路径也不许写 meta.json，实际：${files.join(",")}`);
	assert.ok(files.includes("attempt.json"), "提前结算也要有身份文件（续跑/判活都读它）");
	assert.equal(readIdentity(persisted.runDir)?.threadId, "th-skipped", "threadId 落 attempt.json");
	assert.ok(readReceipt(persisted.runDir), "跳过也是回执，不是抛错");
	// 这条文件本身是"看不见的写者"的最后一道闸：任何新写者都会在这里留下痕迹
	assert.ok(
		!JSON.stringify(readFileSync(join(persisted.runDir, "attempt.json"), "utf8")).includes("meta"),
		"身份文件里不许夹带 meta 快照",
	);
});
