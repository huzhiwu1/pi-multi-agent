/**
 * 提问对账/回填的判据：
 * 1. 文件有、日志没有 → 必须报"缺"，并能在 apply 后补齐（含已答/已取消的终态）；
 * 2. 两边都有但状态不同 → 只报不改（终态不可改写）；
 * 3. 默认不写。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { backfillQuestions, readFileQuestions, reconcileQuestions } from "./question-reconcile.js";

function writeQuestions(runsDir: string, runId: string, questions: unknown[]) {
	const dir = join(runsDir, runId);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "questions.json"), JSON.stringify({ schemaVersion: 1, runId, questions }), "utf8");
}

test("对账：文件有日志没有 → missing；状态不同 → mismatched（只报不改）", () => {
	const runsDir = mkdtempSync(join(tmpdir(), "qrec-"));
	try {
		writeQuestions(runsDir, "run-1", [
			{ questionId: "q1", runId: "run-1", question: "选一个", state: "open" },
			{ questionId: "q2", runId: "run-1", question: "另一个", state: "answered", answer: "A" },
			{ questionId: "q3", runId: "run-1", question: "取消了", state: "cancelled" },
		]);
		const read = readFileQuestions(runsDir);
		assert.equal(read.questions.length, 3);
		assert.deepEqual(read.errors, []);
		const files = read.questions;
		// 日志里只有 q1，且状态一致
		const fold = {
			status: "ok" as const,
			questions: [{ questionId: "q1", runId: "run-1", askedAt: 1, state: "open" as const }],
		};
		const result = reconcileQuestions(files, fold);
		assert.deepEqual(result.missing.map((q) => q.questionId).sort(), ["q2", "q3"]);
		assert.deepEqual(result.mismatched, []);
	} finally {
		rmSync(runsDir, { recursive: true, force: true });
	}
});

test("日志说 open、文件说已答 → 判 staleOpen 并补终态（否则迁移后永远催）", async () => {
	const runsDir = mkdtempSync(join(tmpdir(), "qrec-"));
	const storageRoot = mkdtempSync(join(tmpdir(), "qrec-store-"));
	const { createOrchestrationPort } = await import("./port.js");
	const port = createOrchestrationPort();
	try {
		writeQuestions(runsDir, "run-1", [{ questionId: "q1", runId: "run-1", question: "答过了", state: "answered", answer: "A" }]);
		await port.open({ storageRoot });
		// 日志里只有 asked（双写丢了 answered）
		await port.recordQuestion({ runId: "run-1", questionId: "q1", kind: "asked", prompt: "答过了" });
		const files = readFileQuestions(runsDir).questions;
		const recon = reconcileQuestions(files, await port.journalQuestions());
		assert.deepEqual(
			recon.staleOpen.map((q) => q.questionId),
			["q1"],
		);
		const applied = await backfillQuestions(port, files, { apply: true });
		assert.equal(applied.applied, 1);
		const fold = await port.journalQuestions();
		assert.equal(fold.status === "ok" ? fold.questions[0].state : "", "answered", "补完终态后不该再是待答");
		await port.close();
	} finally {
		await port.close().catch(() => undefined);
		rmSync(runsDir, { recursive: true, force: true });
		rmSync(storageRoot, { recursive: true, force: true });
	}
});

test("坏 questions.json 必须报出来（不许静默跳过）", () => {
	const runsDir = mkdtempSync(join(tmpdir(), "qrec-"));
	try {
		const dir = join(runsDir, "run-bad");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "questions.json"), "{not json", "utf8");
		const read = readFileQuestions(runsDir);
		assert.equal(read.questions.length, 0);
		assert.equal(read.errors.length, 1, "坏文件要能被看见，否则那个 run 的待答会无声消失");
	} finally {
		rmSync(runsDir, { recursive: true, force: true });
	}
});

test("回填：默认不写；apply 后 asked+终态都补上（已取消不会复活）", async () => {
	const runsDir = mkdtempSync(join(tmpdir(), "qrec-"));
	const storageRoot = mkdtempSync(join(tmpdir(), "qrec-store-"));
	const { createOrchestrationPort } = await import("./port.js");
	const port = createOrchestrationPort();
	try {
		writeQuestions(runsDir, "run-1", [
			{ questionId: "q2", runId: "run-1", question: "答过的", state: "answered", answer: "A" },
			{ questionId: "q3", runId: "run-1", question: "取消的", state: "cancelled" },
		]);
		await port.open({ storageRoot });
		const files = readFileQuestions(runsDir).questions;

		const dry = await backfillQuestions(port, files);
		assert.equal(dry.applied, 0, "默认不许写");
		const before = await port.journalQuestions();
		assert.equal(before.status === "ok" ? before.questions.length : -1, 0, "dry-run 不许写");

		const applied = await backfillQuestions(port, files, { apply: true });
		assert.equal(applied.applied, 2);
		const fold = await port.journalQuestions();
		const questions = fold.status === "ok" ? fold.questions : [];
		assert.equal(questions.find((q) => q.questionId === "q2")?.state, "answered");
		assert.equal(questions.find((q) => q.questionId === "q2")?.answer, "A");
		assert.equal(questions.find((q) => q.questionId === "q3")?.state, "cancelled", "取消必须一起回填，否则迁移后复活");
		await port.close();
	} finally {
		await port.close().catch(() => undefined);
		rmSync(runsDir, { recursive: true, force: true });
		rmSync(storageRoot, { recursive: true, force: true });
	}
});
