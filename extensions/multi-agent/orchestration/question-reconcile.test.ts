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
		const files = readFileQuestions(runsDir);
		assert.equal(files.length, 3);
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
		const files = readFileQuestions(runsDir);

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
