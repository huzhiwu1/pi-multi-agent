/**
 * hydrate 判据的用例：**只有完全一致才切到日志**，任何不确定都退回文件并告警。
 * 反例比正例重要——切早了就是"用户的待答凭空消失"。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { hydrateQuestions } from "./question-hydrate.js";

function writeQuestions(runsDir: string, questions: unknown[]) {
	const dir = join(runsDir, "run-1");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "questions.json"), JSON.stringify({ schemaVersion: 1, runId: "run-1", questions }), "utf8");
}

const fakePort = (fold: unknown) => ({
	async journalQuestions() {
		return fold as never;
	},
});

test("完全一致 → 切到 journal", async () => {
	const runsDir = mkdtempSync(join(tmpdir(), "hyd-"));
	try {
		writeQuestions(runsDir, [{ questionId: "q1", runId: "run-1", question: "选一个", state: "open" }]);
		const result = await hydrateQuestions(
			fakePort({ status: "ok", questions: [{ questionId: "q1", runId: "run-1", askedAt: 1, state: "open" }] }),
			runsDir,
		);
		assert.equal(result.source, "journal");
		assert.deepEqual(result.warnings, []);
	} finally {
		rmSync(runsDir, { recursive: true, force: true });
	}
});

test("反例：日志缺一条 → 留在文件源并告警（切过去待答会消失）", async () => {
	const runsDir = mkdtempSync(join(tmpdir(), "hyd-"));
	try {
		writeQuestions(runsDir, [{ questionId: "q1", runId: "run-1", question: "选一个", state: "open" }]);
		const result = await hydrateQuestions(fakePort({ status: "ok", questions: [] }), runsDir);
		assert.equal(result.source, "file");
		assert.match(String(result.warnings[0]), /缺 1 条提问/);
	} finally {
		rmSync(runsDir, { recursive: true, force: true });
	}
});

test("反例：日志说 open、文件说已答 → 留在文件源（切过去会永远催）", async () => {
	const runsDir = mkdtempSync(join(tmpdir(), "hyd-"));
	try {
		writeQuestions(runsDir, [{ questionId: "q1", runId: "run-1", question: "选一个", state: "answered", answer: "A" }]);
		const result = await hydrateQuestions(
			fakePort({ status: "ok", questions: [{ questionId: "q1", runId: "run-1", askedAt: 1, state: "open" }] }),
			runsDir,
		);
		assert.equal(result.source, "file");
		assert.match(String(result.warnings[0]), /先跑 backfill/);
	} finally {
		rmSync(runsDir, { recursive: true, force: true });
	}
});

test("反例：日志损坏 / 读日志失败 → 留在文件源，绝不切成空", async () => {
	const runsDir = mkdtempSync(join(tmpdir(), "hyd-"));
	try {
		writeQuestions(runsDir, [{ questionId: "q1", runId: "run-1", question: "选一个", state: "open" }]);
		const broken = await hydrateQuestions(fakePort({ status: "log-incomplete", reason: "gap" }), runsDir);
		assert.equal(broken.source, "file");
		assert.equal(broken.file.length, 1, "文件源的内容必须还在");
		const failed = await hydrateQuestions(
			{
				async journalQuestions() {
					throw new Error("port not open");
				},
			},
			runsDir,
		);
		assert.equal(failed.source, "file");
		assert.match(String(failed.warnings[0]), /读日志失败/);
	} finally {
		rmSync(runsDir, { recursive: true, force: true });
	}
});

test("反例：日志里多出文件没有的待答 → 不切换（切过去会多催）", async () => {
	const runsDir = mkdtempSync(join(tmpdir(), "hyd-"));
	try {
		writeQuestions(runsDir, []); // 文件里没有
		const result = await hydrateQuestions(
			fakePort({ status: "ok", questions: [{ questionId: "ghost", runId: "run-1", askedAt: 1, state: "open" }] }),
			runsDir,
		);
		assert.equal(result.source, "file");
		assert.match(String(result.warnings[0]), /多出 1 条/);
	} finally {
		rmSync(runsDir, { recursive: true, force: true });
	}
});
