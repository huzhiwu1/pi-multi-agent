/**
 * B2 写端异步化契约：全部从真实 RunResult / 真实端口走一遍，不用伪造分类结果。
 * 重点不是缓存能否更新，而是日志先落盘、单次认领、重启恢复与失败时不假装 awaiting。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createOrchestrationPort, type OrchestrationPort } from "../../extensions/multi-agent/orchestration/port.js";
import type { QuestionState } from "../../extensions/multi-agent/orchestration/question-journal.js";
import { createQuestions, type QuestionDependencies } from "../../extensions/multi-agent/ui/questions.js";
import type { RunResult, SpawnArgs } from "../../extensions/multi-agent/core/types.js";

/** 会话归属只写在 attempt.json（meta.json 已退役，C2）：提问的 current() 靠它判断会话是否还一致。 */
function plantIdentity(runDir: string, threadId: string) {
	mkdirSync(runDir, { recursive: true });
	writeFileSync(
		join(runDir, "attempt.json"),
		JSON.stringify({ ownerPid: process.pid, attemptId: "run-contract@1", startedAt: Date.now(), status: "done", threadId }),
	);
}

function realDependencies(port: OrchestrationPort): QuestionDependencies {
	return {
		ensure: async () => {},
		write: (facts) => port.recordQuestions(facts),
		claim: (runId, questionId, answer) => port.claimQuestionAnswer(runId, questionId, answer),
		hydrate: async () => {
			const folded = await port.journalQuestions();
			if (folded.status !== "ok") throw new Error(folded.reason);
			return folded.questions;
		},
	};
}

async function questionFixture(t: TestContext) {
	const runsDir = mkdtempSync(join(tmpdir(), "question-write-runs-"));
	const storageRoot = mkdtempSync(join(tmpdir(), "question-write-store-"));
	const port = createOrchestrationPort();
	await port.open({ storageRoot });
	t.after(async () => {
		await port.close().catch(() => undefined);
		rmSync(runsDir, { recursive: true, force: true });
		rmSync(storageRoot, { recursive: true, force: true });
	});
	const deps = realDependencies(port);
	const questions = createQuestions(runsDir, deps);
	const runDir = join(runsDir, "run-contract");
	mkdirSync(runDir, { recursive: true });
	const result = {
		id: "run-contract",
		name: "contract",
		status: "completed",
		threadId: "thread-contract",
		lastMessage: JSON.stringify({
			status: "blocked",
			blocker: "选择哪个方案？",
			nextStep: "继续",
			summary: "需要输入",
			report: "证据",
		}),
		commands: [],
		messages: [],
	} as unknown as RunResult;
	const args = { agent: "codex", cwd: runsDir, questionTask: { task: "原任务", cwd: runsDir } } as SpawnArgs;
	await questions.finish(result, args);
	assert.equal(result.status, "awaiting");
	plantIdentity(runDir, result.threadId!);
	return { runsDir, storageRoot, port, deps, questions, result, args, runDir };
}

test("答复丢失：成功答复已追加日志，重启后不会重新出现", async (t) => {
	const f = await questionFixture(t);
	await f.questions.consume(f.result.questionId!, "采用方案 A");
	const restarted = createQuestions(f.runsDir, f.deps);
	await restarted.ready();
	assert.equal(restarted.peek(f.result.questionId!), undefined);
	const folded = await f.port.journalQuestions();
	assert.equal(folded.status === "ok" ? folded.questions[0].answer : undefined, "采用方案 A");
});

test("重复消费：两个会话从同一 open 快照答复，只有一个认领成功", async (t) => {
	const f = await questionFixture(t);
	const other = createQuestions(f.runsDir, f.deps);
	await other.ready();
	const outcomes = await Promise.allSettled([
		f.questions.consume(f.result.questionId!, "第一个答案"),
		other.consume(f.result.questionId!, "第二个答案"),
	]);
	assert.equal(outcomes.filter((outcome) => outcome.status === "fulfilled").length, 1);
	assert.equal(outcomes.filter((outcome) => outcome.status === "rejected").length, 1);
	const folded = await f.port.journalQuestions();
	assert.equal(folded.status === "ok" ? folded.questions[0].state : undefined, "answered");
});

test("崩溃后已答：answered 已提交但旧缓存消失，恢复仍保持已答", async (t) => {
	const f = await questionFixture(t);
	const claimed = await f.port.claimQuestionAnswer(f.result.id, f.result.questionId!, "崩溃前已收到");
	assert.deepEqual(claimed, { claimed: true });
	const recovered = createQuestions(f.runsDir, f.deps);
	await recovered.recover();
	assert.equal(recovered.peek(f.result.questionId!), undefined);
	await assert.rejects(() => recovered.consume(f.result.questionId!, "重复答案"), /answered/);
});

test("端口不可用：finish 失败收尾，不写缓存也不生成 questions.json", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "question-unavailable-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const deps: QuestionDependencies = {
		ensure: async () => {},
		hydrate: async () => [],
		claim: async () => ({ claimed: false }),
		write: async () => {
			throw new Error("storage-readonly: unavailable");
		},
	};
	const questions = createQuestions(root, deps);
	const result = {
		id: "run-no-port",
		status: "completed",
		threadId: "thread-no-port",
		lastMessage: JSON.stringify({ status: "blocked", blocker: "必须回答", nextStep: "继续", summary: "需要输入" }),
	} as RunResult;
	await questions.finish(result, { agent: "codex", cwd: root });
	assert.equal(result.status, "failed");
	assert.match(result.bridgeError ?? "", /question persistence failed/);
	assert.equal(questions.peek("anything"), undefined);
	assert.equal(existsSync(join(root, "run-no-port", "questions.json")), false);
});

test("启动空窗：hydrate 未完成时同步读为空，ready 后读到既有问题", async (t) => {
	const f = await questionFixture(t);
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const delayed = realDependencies(f.port);
	const hydrate = delayed.hydrate;
	delayed.hydrate = async () => {
		await gate;
		return hydrate();
	};
	const restarting = createQuestions(f.runsDir, delayed);
	const legacyPath = join(f.runDir, "questions.json");
	const legacy = JSON.stringify({ schemaVersion: 1, runId: f.result.id, questions: [{ questionId: "legacy-only", state: "open" }] });
	writeFileSync(legacyPath, legacy);
	assert.deepEqual(restarting.open(), [], "接受启动空窗，但不能把未 hydration 的旧问题当成已消失");
	release();
	await restarting.ready();
	assert.equal(restarting.open()[0]?.questionId, f.result.questionId);
	assert.equal(restarting.peek("legacy-only"), undefined);
	assert.equal(existsSync(legacyPath), true, "存量文件不迁移也不删除");
});

test("finish 原子性：取消旧题与新增同批提交，失败时两者都不改", async (t) => {
	const f = await questionFixture(t);
	const batches: string[][] = [];
	const recording = realDependencies(f.port);
	const write = recording.write;
	recording.write = async (facts) => {
		batches.push(facts.map((fact) => fact.kind));
		await write(facts);
	};
	const questions = createQuestions(f.runsDir, recording);
	await questions.ready();
	f.result.status = "completed";
	f.result.lastMessage = JSON.stringify({ status: "blocked", blocker: "新的问题", nextStep: "继续", summary: "需要输入" });
	await questions.finish(f.result, f.args);
	plantIdentity(f.runDir, f.result.threadId!);
	assert.deepEqual(batches.at(-1), ["cancelled", "asked"]);
	const folded = await f.port.journalQuestions();
	const states = (folded.status === "ok" ? folded.questions : ([] as readonly QuestionState[])).map((question) => question.state);
	assert.deepEqual(states, ["cancelled", "open"]);

	const before = batches.length;
	recording.write = async () => {
		throw new Error("commit failed");
	};
	f.result.status = "completed";
	f.result.lastMessage = JSON.stringify({ status: "blocked", blocker: "不应落盘的问题", nextStep: "继续", summary: "需要输入" });
	await questions.finish(f.result, f.args);
	assert.equal(f.result.status, "failed");
	assert.equal(batches.length, before, "失败发生在端口，不应先改缓存或伪造成功批次");
	assert.equal(questions.open()[0]?.question, "新的问题");
});
