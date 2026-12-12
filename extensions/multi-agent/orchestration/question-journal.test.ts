/**
 * 提问日志的 fold 用例。重点有三条（都是"写错会静默错"的）：
 * 1. **答了空串 ≠ 没答**：footer 计数与 alt+a 列表靠这个区分；
 * 2. **后到的答复不改写第一次的答案**（与派发终态同一口径）；
 * 3. 一个 run 的链坏了不影响别的 run，但整体判 log-incomplete（不许拿坏日志当真）。
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { foldQuestions, toAskedFacts, unanswered, type QuestionPayload } from "./question-journal.js";

const kind = "orchestration.question";
const asked = (runId: string, questionId: string, seq: number, prevSeq: number | null): { kind: string; data: QuestionPayload } => ({
	kind,
	data: { runId, questionId, kind: "asked", seq, prevSeq, at: 1, prompt: "选一个" },
});
const answered = (
	runId: string,
	questionId: string,
	seq: number,
	prevSeq: number,
	answer: string | null,
): { kind: string; data: QuestionPayload } => ({
	kind,
	data: { runId, questionId, kind: "answered", seq, prevSeq, at: 2, answer },
});

test("问了没答 → 出现在未答列表；答了 → 不在", () => {
	const fold = foldQuestions([asked("r1", "q1", 1, null), asked("r1", "q2", 2, 1), answered("r1", "q2", 3, 2, "A")]);
	assert.equal(fold.status, "ok");
	const questions = fold.status === "ok" ? fold.questions : [];
	assert.deepEqual(
		unanswered(questions).map((question) => question.questionId),
		["q1"],
	);
	assert.equal(questions.find((question) => question.questionId === "q2")?.answer, "A");
});

test("notified 是日志事实：fold 保留首次通知时刻且不改答复状态", () => {
	const fold = foldQuestions([
		asked("r1", "q1", 1, null),
		{ kind, data: { runId: "r1", questionId: "q1", kind: "notified", seq: 2, prevSeq: 1, at: 7 } },
		{ kind, data: { runId: "r1", questionId: "q1", kind: "notified", seq: 3, prevSeq: 2, at: 9 } },
	]);
	const questions = fold.status === "ok" ? fold.questions : [];
	assert.equal(questions[0].notifiedAt, 7);
	assert.equal(questions[0].state, "open");
});
test("答了空串也算答过（与'没答'必须区分）", () => {
	const fold = foldQuestions([asked("r1", "q1", 1, null), answered("r1", "q1", 2, 1, "")]);
	const questions = fold.status === "ok" ? fold.questions : [];
	assert.equal(questions[0].answer, "");
	assert.deepEqual(unanswered(questions), [], "空答复已经消费掉这个问题，不该继续催");
});

test("后到的答复不改写第一次（与终态不可改写同一口径）", () => {
	const fold = foldQuestions([asked("r1", "q1", 1, null), answered("r1", "q1", 2, 1, "first"), answered("r1", "q1", 3, 2, "second")]);
	const questions = fold.status === "ok" ? fold.questions : [];
	assert.equal(questions[0].answer, "first");
});

test("链坏 → log-incomplete，且不返回任何问题（不许拿坏日志当真）", () => {
	const fold = foldQuestions([asked("r1", "q1", 1, null), answered("r1", "q1", 3, 1, "x")]);
	assert.equal(fold.status, "log-incomplete");
	if (fold.status === "log-incomplete") assert.match(fold.reason, /^r1: gap/);
});

test("形状坏（缺 questionId / 非整数 seq）→ log-incomplete，不许静默丢", () => {
	for (const bad of [
		{ runId: "r1", kind: "asked", seq: 1, prevSeq: null, at: 1 },
		{ runId: "r1", questionId: "q1", kind: "asked", seq: "1", prevSeq: null, at: 1 },
	]) {
		const fold = foldQuestions([{ kind, data: bad }]);
		assert.equal(fold.status, "log-incomplete");
	}
});

test("别的 kind 被忽略（同一会话里有派发条目）", () => {
	const fold = foldQuestions([{ kind: "orchestration.dispatch", data: { runId: "r1" } }, asked("r1", "q1", 1, null)]);
	assert.equal(fold.status, "ok");
	assert.equal(fold.status === "ok" ? fold.questions.length : 0, 1);
});

test("真实链路：createQuestions.finish 批量写日志，hydrate 能读回", async () => {
	const { createQuestions } = await import("../ui/questions.js");
	const { createOrchestrationPort } = await import("./port.js");
	const { mkdtempSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");

	const runsDir = mkdtempSync(join(tmpdir(), "qchain-runs-"));
	const storageRoot = mkdtempSync(join(tmpdir(), "qchain-store-"));
	const port = createOrchestrationPort();
	try {
		await port.open({ storageRoot });
		const questions = createQuestions(runsDir, {
			ensure: async () => {},
			write: (facts) => port.recordQuestions(facts),
			claim: (runId, questionId, answer) => port.claimQuestionAnswer(runId, questionId, answer),
			hydrate: async () => {
				const folded = await port.journalQuestions();
				if (folded.status !== "ok") throw new Error(folded.reason);
				return folded.questions;
			},
		});
		const runDir = join(runsDir, "run-1");
		mkdirSync(runDir, { recursive: true });
		writeFileSync(join(runDir, "meta.json"), JSON.stringify({ status: "awaiting", threadId: "t1" }), "utf8");
		const result = {
			id: "run-1",
			name: "demo",
			status: "completed",
			threadId: "t1",
			lastMessage: JSON.stringify({ status: "blocked", blocker: "选哪个？", nextStep: "等你答", summary: "s", report: "r" }),
		} as unknown as Parameters<typeof questions.finish>[0];
		await questions.finish(result, { agent: "codex", cwd: runDir } as never);
		assert.equal(result.status, "awaiting");
		const fold = await port.journalQuestions();
		assert.equal(fold.status, "ok");
		assert.equal(fold.status === "ok" ? fold.questions.length : 0, 1, "日志里要有这条提问");
	} finally {
		await port.close().catch(() => undefined);
		rmSync(runsDir, { recursive: true, force: true });
		rmSync(storageRoot, { recursive: true, force: true });
	}
});

test("取消是事实：已取消的问题不算待答（否则迁移后会一直催）", () => {
	const fold = foldQuestions([
		asked("r1", "q1", 1, null),
		{ kind, data: { runId: "r1", questionId: "q1", kind: "cancelled", seq: 2, prevSeq: 1, at: 3, reason: "replaced" } },
	]);
	const questions = fold.status === "ok" ? fold.questions : [];
	assert.equal(questions[0].state, "cancelled");
	assert.deepEqual(unanswered(questions), [], "取消的不该继续催");
});

test("取消是终态：之后再来的 answered 不许把它改回 answered", () => {
	const fold = foldQuestions([
		asked("r1", "q1", 1, null),
		{ kind, data: { runId: "r1", questionId: "q1", kind: "cancelled", seq: 2, prevSeq: 1, at: 3 } },
		answered("r1", "q1", 3, 2, "迟到的答案"),
	]);
	const questions = fold.status === "ok" ? fold.questions : [];
	assert.equal(questions[0].state, "cancelled");
	assert.deepEqual(unanswered(questions), []);
});

test("asked 带全字段时 fold 保留（过期/修订号/续跑规格，迁移后要用）", () => {
	const fold = foldQuestions([
		{
			kind,
			data: {
				runId: "r1",
				questionId: "q1",
				kind: "asked",
				seq: 1,
				prevSeq: null,
				at: 1,
				prompt: "选一个",
				expiresAt: 99_999,
				revision: 3,
				threadId: "t-1",
				resumeSpec: { task: "继续", cwd: "/repo" },
				owner: "user",
			},
		},
	]);
	const question = fold.status === "ok" ? fold.questions[0] : undefined;
	assert.equal(question?.expiresAt, 99_999);
	assert.equal(question?.revision, 3);
	assert.equal(question?.threadId, "t-1");
	assert.equal(question?.resumeSpec?.cwd, "/repo");
	assert.equal(question?.owner, "user");
});

test("字段映射只有一处：toAskedFacts 覆盖读端要用的全部字段（防手写漏）", async () => {
	const facts = toAskedFacts({
		runId: "r1",
		questionId: "q1",
		question: "选一个",
		options: ["A"],
		expiresAt: 123,
		revision: 2,
		threadId: "t1",
		resumeSpec: { task: "继续", cwd: "/repo", worktree: true },
		agent: "codex",
		context: "ctx",
		nextStep: "step",
		owner: "user",
		worktree: "/repo-wt",
		kind: "decision",
		discussionDir: "/repo/.pi/discussion/run-1",
	});
	assert.deepEqual(Object.keys(facts).sort(), [
		"agent",
		"context",
		"decisionKind",
		"discussionDir",
		"expiresAt",
		"nextStep",
		"options",
		"owner",
		"prompt",
		"questionId",
		"resumeSpec",
		"revision",
		"runId",
		"threadId",
		"worktree",
	]);
	// 只多两个空键不算覆盖：待裁决的两个字段必须真的映到值
	assert.equal(facts.decisionKind, "decision");
	assert.equal(facts.discussionDir, "/repo/.pi/discussion/run-1");
});
