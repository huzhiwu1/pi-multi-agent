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
