import assert from "node:assert/strict";
import { test } from "node:test";

test("判活：作业仍在跑时，即使 owner 死、没有心跳，也**不**标 orphaned", async (t) => {
	const { createRunRecovery } = await import("./runs.js");
	const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const root = mkdtempSync(join(tmpdir(), "alive-job-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));

	const runsRoot = join(root, "runs");
	const jobsRoot = join(root, "codex-jobs");
	const runDir = join(runsRoot, "run-x");
	mkdirSync(runDir, { recursive: true });
	// owner 999999 不存在 → pid 层判死；但作业快照里 status=running
	writeFileSync(join(runDir, "meta.json"), JSON.stringify({ id: "run-x", status: "running", ownerPid: 999999, jobId: "job-x" }));
	mkdirSync(jobsRoot, { recursive: true });
	writeFileSync(
		join(jobsRoot, "job-x.json"),
		JSON.stringify({ schemaVersion: 1, id: "job-x", label: "x", startedAt: 1, status: "running" }),
	);

	// 显式传 runsRoot / jobsRoot：默认值指向真实 ~/.pi/agent，测试不能碰
	const recovery = createRunRecovery(runsRoot, jobsRoot);
	recovery.refresh(new Map());
	const meta = JSON.parse(readFileSync(join(runDir, "meta.json"), "utf8"));
	assert.equal(meta.status, "running", "作业还在跑 → 不能标 orphaned（否则 UI 会说'没人在跑却有作业在收尾'）");
});

test("只有 meta.json 的终态 run 保留恢复所需的执行证据", async (t) => {
	const { createRunRecovery } = await import("./runs.js");
	const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const root = mkdtempSync(join(tmpdir(), "meta-only-recovery-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));

	const runDir = join(root, "run-meta-only");
	mkdirSync(runDir, { recursive: true });
	const integrity = { schemaVersion: 1, status: "completed", complete: true, partial: false, artifacts: [] };
	const usage = { input: 12, cached: 4, output: 3, reasoning: 1 };
	const structured = { status: "completed", summary: "从元数据恢复", report: "证据" };
	writeFileSync(
		join(runDir, "meta.json"),
		JSON.stringify({ id: "run-meta-only", status: "completed", jobId: "job-meta-only", integrity, usage, credits: 2.5, structured }),
	);

	const jobs = new Map();
	createRunRecovery(root, join(root, "codex-jobs")).refresh(jobs);
	const recovered = jobs.get("job-meta-only")!.results[0];
	assert.deepEqual(recovered.integrity, integrity);
	assert.deepEqual(recovered.usage, usage);
	assert.equal(recovered.credits, 2.5);
	assert.deepEqual(recovered.structured, structured);
});
