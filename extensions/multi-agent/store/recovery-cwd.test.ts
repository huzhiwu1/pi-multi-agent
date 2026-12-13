import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Job } from "../core/types.js";
import type { JournalRun } from "../orchestration/journal.js";
import { createRunRecovery } from "./runs.js";

/**
 * 接管范围必须按工作目录限定：
 * board 是实时进度流，两个 Pi 窗口各自接管对方目录的任务会重复通知，
 * 甚至让 A 窗口看到 B 窗口的任务在等回答。跨目录任务留给它自己的窗口。
 */
function runWith(root: string, name: string, meta: Record<string, unknown>) {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "meta.json"), JSON.stringify({ name, status: "completed", ...meta }));
}

test("recovery adopts runs of the current cwd, skips other directories, keeps legacy without cwd", () => {
	const root = mkdtempSync(join(tmpdir(), "recovery-cwd-"));
	try {
		runWith(root, "run-here", {});
		runWith(root, "run-other", {});
		runWith(root, "run-legacy", {}); // 老记录：日志里也没有 cwd
		// cwd 只认 settled 日志（spec §5.4）：meta.cwd / jobSnapshot.cwd 都不再兜底
		const journalRuns = new Map<string, JournalRun>([
			[
				"run-here",
				{
					runId: "run-here",
					phase: "settled",
					intents: 1,
					settlings: 1,
					lastAt: 1,
					status: "completed",
					jobId: "job-here",
					cwd: "/repo/here",
				},
			],
			[
				"run-other",
				{
					runId: "run-other",
					phase: "settled",
					intents: 1,
					settlings: 1,
					lastAt: 1,
					status: "completed",
					jobId: "job-other",
					cwd: "/repo/other",
				},
			],
			[
				"run-legacy",
				{ runId: "run-legacy", phase: "settled", intents: 1, settlings: 1, lastAt: 1, status: "completed", jobId: "job-legacy" },
			],
		]);

		const jobs = new Map<string, Job>();
		createRunRecovery(root, join(root, "jobs"), "/repo/here", journalRuns).refresh(jobs);

		assert.ok(jobs.has("job-here"), "同 cwd 的任务应被接管");
		assert.equal(jobs.get("job-here")!.cwd, "/repo/here", "接管时应带上 cwd，供 footer 分层显示");
		assert.equal(jobs.has("job-other"), false, "别的目录的任务不应被接管（避免跨窗口重复推流）");
		assert.ok(jobs.has("job-legacy"), "没有 cwd 的历史记录仍应接管，避免变成孤儿");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
