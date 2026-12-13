/**
 * 对账用例（B3 收口）：三个读端（job-query / metrics / receipt 的 readSteeringHistory）
 * 的派生值只依赖编排日志——同一 run 有 meta.json 与删掉 meta.json 两次重建必须逐项相同。
 * 用真实 storage（createOrchestrationPort）写日志，再走同步读端，锁住"读端没偷偷回读 meta"。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOrchestrationPort } from "../orchestration/port.js";
import { rebuildCostMetrics } from "./metrics.js";
import { findRunsByJobId } from "./job-query.js";
import { readSteeringHistory } from "./receipt.js";

test("删掉 meta.json 后 job-query/metrics/receipt 的派生值逐项相同", async (context) => {
	const base = mkdtempSync(join(tmpdir(), "journal-rebuild-"));
	const previousAgentDir = process.env.PI_AGENT_DIR;
	process.env.PI_AGENT_DIR = base;
	context.after(() => {
		if (previousAgentDir === undefined) delete process.env.PI_AGENT_DIR;
		else process.env.PI_AGENT_DIR = previousAgentDir;
		rmSync(base, { recursive: true, force: true });
	});
	const runsRoot = join(base, "runs");
	const journalDay = join(base, "orchestration", "owner-1", "2026-12-13");
	mkdirSync(journalDay, { recursive: true });
	const port = createOrchestrationPort();
	await port.open({ storageRoot: journalDay });
	const settledFacts = {
		runId: "run-with-meta",
		status: "done",
		name: "对账任务",
		agent: "codex",
		durationMs: 60_000,
		turns: 2,
		steering: [
			{ turn: 1, status: "applied" as const },
			{ turn: 2, status: "dropped" as const, reason: "late" },
		],
		profile: "default",
		jobId: "job-a",
		cwd: "/tmp/repo",
		startedAt: 1_700_000_000_000,
		threadId: "th-1",
		worktree: undefined,
		structured: { status: "completed" },
		patch: undefined,
		verify: "pnpm test",
		planOnly: false,
	};
	await port.recordSettled(settledFacts);
	await port.recordSettled({ runId: "run-no-meta", status: "failed", name: "另一个", jobId: "job-a", startedAt: 1_700_000_000_001 });
	await port.close();
	for (const runId of ["run-with-meta", "run-no-meta"]) {
		const dir = join(runsRoot, runId);
		mkdirSync(dir, { recursive: true });
		if (runId === "run-with-meta") {
			// meta.json 是旧派生落盘：对账要证明读端不依赖它
			writeFileSync(
				join(dir, "meta.json"),
				JSON.stringify({
					id: runId,
					jobId: "job-a",
					name: "对账任务",
					turns: 2,
					steering: settledFacts.steering,
					startedAt: 1_700_000_000_000,
				}),
			);
			writeFileSync(
				join(dir, "bridge-events.jsonl"),
				`${JSON.stringify({ schemaVersion: 1, runId, attemptId: "first", type: "attempt-ended", payload: { durationMs: 60_000, cost: { tokens: { input: 100, cached: 40, output: 10 }, credits: 0 } } })}\n`,
			);
		}
	}
	const runDir = join(runsRoot, "run-with-meta");
	const jobQuery = () => findRunsByJobId(runsRoot, "job-a");
	const steeringHistory = () => readSteeringHistory(runDir);
	const metrics = () => rebuildCostMetrics(runsRoot);
	const before = {
		jobs: jobQuery(),
		steering: steeringHistory(),
		metrics: metrics(),
	};
	assert.deepEqual(before.jobs.dirs.sort(), ["run-no-meta", "run-with-meta"]);
	assert.equal(before.jobs.metas.length, 2);
	// 按 runId 取名字，不依赖列表顺序：顺序由 startedAt+runId 决定（与旧 meta 口径一致），
	// 而本用例要锁的是"字段名与值不变"，不是某一次的具体排序。
	const nameOf = (dir: string) => (before.jobs.metas[before.jobs.dirs.indexOf(dir)] as { name?: string }).name;
	assert.equal(nameOf("run-with-meta"), "对账任务");
	assert.equal(nameOf("run-no-meta"), "另一个");
	assert.equal(before.steering?.turns, 2);
	assert.equal(before.steering?.steering.length, 2);
	assert.equal(before.metrics.totalDispatches, 2);
	assert.equal(before.metrics.counts.completed, 1);
	assert.equal(before.metrics.counts.failed, 1);
	rmSync(join(runDir, "meta.json"), { force: true });
	const after = {
		jobs: jobQuery(),
		steering: steeringHistory(),
		metrics: metrics(),
	};
	assert.deepEqual(after.jobs, before.jobs, "删掉 meta 后 job 列表不得变化");
	assert.deepEqual(after.steering, before.steering, "删掉 meta 后 steering 历史不得变化");
	assert.deepEqual(after.metrics, before.metrics, "删掉 meta 后成本快照不得变化");
});
