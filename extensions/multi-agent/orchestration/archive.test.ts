/**
 * 归档压缩的契约（口径 A：终态永久 / 过程 7 天）。
 *
 * 为什么锁这些：归档是"删源目录之前唯一一次保全机会"——漏掉一条终态，历史就永久少一轮；
 * 多留一条过程事实，日志就会无限长。两个方向都要有用例。
 * 输入用**真实的 payload 形状**（DispatchEntry/QuestionEntry 的 data），不是构造好的结论。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { compactEntries } from "./archive.js";
import { DispatchEntry, foldJournal } from "./journal.js";
import { QuestionEntry, foldQuestions } from "./question-journal.js";

const dispatch = (runId: string, kind: "intent" | "settled", seq = 1) => ({
	kind: DispatchEntry.kind,
	// settled 的 status 是**必填**（没有结论的 settled 无意义），所以 fixture 必须像真事实
	data: { runId, kind, seq, prevSeq: seq > 1 ? seq - 1 : null, at: 1, ...(kind === "settled" ? { status: "done" } : {}) } as never,
});
const question = (runId: string, questionId: string, kind: string) => ({
	kind: QuestionEntry.kind,
	data: { runId, questionId, kind, at: 1, askedAt: 1, state: "open" } as never,
});

test("过程事实被丢弃，终态事实保留（删除目录不能带走结论）", () => {
	const kept = compactEntries([dispatch("r1", "intent"), dispatch("r1", "settled", 2)]);
	assert.deepEqual(
		kept.map((entry) => (entry.data as { kind: string }).kind),
		["settled"],
	);
});

test("提问：asked + answered 成对保留（孤立 answered 说不清问的是什么）", () => {
	const kept = compactEntries([
		question("r1", "q1", "asked"),
		question("r1", "q1", "answered"),
		question("r2", "q2", "asked"), // 未终态：连同目录一起过期
	]);
	assert.deepEqual(
		kept.map((entry) => (entry.data as { kind: string }).kind),
		["asked", "answered"],
	);
});

test("parity：归档后的折叠结果与归档前一致（终态部分逐项相同）", () => {
	const source = [
		dispatch("r1", "intent"),
		dispatch("r1", "settled", 2),
		question("r1", "q1", "asked"),
		question("r1", "q1", "cancelled"),
	];
	const before = foldJournal(source);
	const after = foldJournal(compactEntries(source));
	assert.equal(before.status, "ok");
	assert.equal(after.status, "ok");
	assert.deepEqual(
		after.status === "ok" ? after.runs.map((run) => [run.runId, run.phase]) : [],
		before.status === "ok" ? before.runs.map((run) => [run.runId, run.phase]) : [],
		"归档不能改变任何 run 的相位",
	);
	const qAfter = foldQuestions(compactEntries(source));
	assert.equal(qAfter.status, "ok");
	assert.deepEqual(
		qAfter.status === "ok" ? qAfter.questions.map((item) => [item.questionId, item.state]) : [],
		[["q1", "cancelled"]],
		"提问的终态必须保住",
	);
});

test("坏形状的自家 kind 直接失败，不把它当过程事实静默删掉", () => {
	assert.throws(() => compactEntries([{ kind: DispatchEntry.kind, data: "not-an-object" as never }]), /malformed/);
});
