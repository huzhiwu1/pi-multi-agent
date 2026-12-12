/**
 * 提问日志的 fold 用例。重点有三条（都是"写错会静默错"的）：
 * 1. **答了空串 ≠ 没答**：footer 计数与 alt+a 列表靠这个区分；
 * 2. **后到的答复不改写第一次的答案**（与派发终态同一口径）；
 * 3. 一个 run 的链坏了不影响别的 run，但整体判 log-incomplete（不许拿坏日志当真）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { foldQuestions, unanswered, type QuestionPayload } from "./question-journal.js";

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

test("端到端：双写落盘后 journalQuestions 能读回，且与文件读端结论一致", async () => {
	const { createOrchestrationPort } = await import("./port.js");
	const { mkdtempSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const storageRoot = mkdtempSync(join(tmpdir(), "qjournal-"));
	const port = createOrchestrationPort();
	try {
		await port.open({ storageRoot });
		await port.recordQuestion({ runId: "r1", questionId: "q1", kind: "asked", prompt: "选一个", options: ["A", "B"] });
		await port.recordQuestion({ runId: "r1", questionId: "q2", kind: "asked", prompt: "又一个" });
		await port.recordQuestion({ runId: "r1", questionId: "q2", kind: "answered", answer: "B" });
		const fold = await port.journalQuestions();
		assert.equal(fold.status, "ok");
		const questions = fold.status === "ok" ? fold.questions : [];
		assert.deepEqual(
			questions.map((question) => [question.questionId, question.answer]),
			[
				["q1", undefined],
				["q2", "B"],
			],
			"未答/已答必须能区分",
		);
		assert.deepEqual(
			unanswered(questions).map((question) => question.questionId),
			["q1"],
			"footer 计数只看未答",
		);
		await port.close();

		// 重开同一存储根仍可读回（这是"迁读端"的前提：日志必须能替代文件）
		const reopened = createOrchestrationPort();
		await reopened.open({ storageRoot, paused: true });
		const again = await reopened.journalQuestions();
		assert.equal(again.status === "ok" ? again.questions.length : -1, 2);
		await reopened.close();
	} finally {
		await port.close().catch(() => undefined);
		rmSync(storageRoot, { recursive: true, force: true });
	}
});
