/**
 * B3 删 checkpoint.json 之后的回归锁：「删摘要，但别删续跑」。
 *
 * 为什么需要这个文件：旧实现（store/checkpoint.ts，已退役）在续跑派发前会给
 * prompt / continuePrompt 注入「上次已完成：…不要重做已完成的工作」摘要，摘要的查找
 * 又依赖 resumeThread（扫同 threadId 的历史 run 目录）。两者耦合在同一个调用里，
 * 删摘要时很容易把 resumeThread 的下游传递一起删掉——续跑就静默退化成全新会话。
 * 这里用假 CLI 捕获真实派发参数，分别钉住两个契约：
 * ① 即使历史 run 目录里还残留 checkpoint.json，派发提示词也逐字等于编译出的 brief（无任何前缀）；
 * ② resume 的 threadId 仍然进入下游 argv（codex 方言是 `resume <threadId>`）。
 *
 * 边界：只断言编排出口的提示词与 argv 事实，不测 codex 自身的 resume 行为。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createExtensionState } from "../app/state.js";
import { createOrchestrator } from "./orchestrator.js";
import type { TaskSpec } from "../core/types.js";
import { APP_SERVER_FIXTURE_PRELUDE } from "../../../test/helpers/app-server-fixture.js";

interface CapturedCall {
	args: string[];
	prompt: string;
}

/** 假 CLI：把收到的 argv 与 stdin 提示词逐字记进 calls.log，再输出一份合法报告。 */
function setupResumeHarness(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "continue-prompt-"));
	const cwd = join(root, "repo");
	mkdirSync(cwd);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	for (const args of [
		["init", "-q"],
		["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "base"],
	])
		assert.equal(spawnSync("git", args, { cwd }).status, 0, "测试前提是真实 git 仓库");
	const bin = join(root, "fake.cjs");
	const calls = join(root, "calls.log");
	writeFileSync(
		bin,
		`#!${process.execPath}
${APP_SERVER_FIXTURE_PRELUDE}
const fs=require('node:fs');
const args=process.argv.slice(2),out=args[args.indexOf('-o')+1];
let prompt='';
process.stdin.setEncoding('utf8');
process.stdin.on('data',(chunk)=>{prompt+=chunk;});
process.stdin.on('end',()=>{
	fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify({args,prompt})+String.fromCharCode(10));
	fs.writeFileSync(out,JSON.stringify({status:'completed',summary:'ok',report:'evidence',changedFiles:[],tests:'',blocker:'',nextStep:''}));
	console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({status:'completed',summary:'ok',report:'evidence',changedFiles:[],tests:'',blocker:'',nextStep:''})}}));
	console.log(JSON.stringify({type:'turn.completed'}));
	process.exit(0);
});
}
`,
		{ mode: 0o755 },
	);
	const runsDir = join(root, "runs");
	const state = createExtensionState(undefined, { runsDir, questions: true });
	t.after(() => state.appServerPool?.closeAll());
	const orchestrator = createOrchestrator(state.board, state);
	const base = (extra: Partial<TaskSpec> = {}) => ({
		task: "do the thing",
		transport: "app-server" as const,
		binPath: bin,
		structured: false,
		...extra,
	});
	/** 在 runs 根下伪造一个"同 threadId 的历史 run"，并留下旧格式的 checkpoint.json。 */
	const plantStaleCheckpoint = (threadId: string) => {
		const previousRunDir = join(runsDir, "prev-thread-run");
		mkdirSync(previousRunDir, { recursive: true });
		writeFileSync(join(previousRunDir, "meta.json"), JSON.stringify({ id: "prev-thread-run", threadId, status: "completed" }));
		writeFileSync(
			join(previousRunDir, "checkpoint.json"),
			JSON.stringify({
				lastPhase: "tool",
				lastToolCall: "cat src/stale-command.ts",
				filesTouched: ["src/stale-touched.ts"],
				attempts: 2,
			}),
		);
		return previousRunDir;
	};
	const dispatchResume = async (threadId: string) => {
		const results = await orchestrator.runBatch({ tasks: [base({ resume: threadId })], baseCwd: cwd });
		assert.equal(results.length, 1);
		assert.equal(results[0].status, "completed", `续跑派发必须成功，实际 ${results[0].status}: ${results[0].error ?? ""}`);
		assert.ok(existsSync(calls), "假 CLI 必须真的被调用过");
		const lines = readFileSync(calls, "utf8").trim().split("\n").filter(Boolean);
		return { result: results[0], call: JSON.parse(lines[0]) as CapturedCall };
	};
	return { root, cwd, runsDir, base, plantStaleCheckpoint, dispatchResume };
}

test("残留的 checkpoint.json 不再进入派发提示词：stdin 逐字等于 brief，无摘要前缀", async (t) => {
	const harness = setupResumeHarness(t);
	const threadId = randomUUID();
	const previousRunDir = harness.plantStaleCheckpoint(threadId);
	assert.ok(existsSync(join(previousRunDir, "checkpoint.json")), "前提：历史 run 里确实躺着旧 checkpoint");
	const { result, call } = await harness.dispatchResume(threadId);
	// 旧实现会把 checkpoint 内容拼进提示词；这些标记一个都不许再出现
	for (const forbidden of ["上次已完成", "不要重做已完成的工作", "src/stale-touched.ts", "src/stale-command.ts"])
		assert.ok(!call.prompt.includes(forbidden), `提示词里不应出现摘要残留「${forbidden}」`);
	// 逐字相等：提示词就是落盘的 briefing.md 本身，前面没有拼任何东西
	assert.equal(call.prompt, readFileSync(join(result.runDir!, "briefing.md"), "utf8"), "stdin 提示词必须逐字等于 brief 原文");
});

test("resume 的 threadId 仍然传给下游：argv 里带 resume <threadId>", async (t) => {
	const harness = setupResumeHarness(t);
	const threadId = randomUUID();
	harness.plantStaleCheckpoint(threadId);
	const { call } = await harness.dispatchResume(threadId);
	const resumePosition = call.args.indexOf("resume");
	assert.ok(resumePosition >= 0, `argv 必须包含 resume 子命令，实际 ${JSON.stringify(call.args)}`);
	assert.equal(call.args[resumePosition + 1], threadId, "resume 后面必须跟原 threadId（续跑能力不随摘要一起删）");
});
