/**
 * 回归：恢复期只认回执（meta.json 退役 C1）。
 *
 * 锁住两条契约：
 * 1. 有回执 → `refresh()` 从 `receipt.evidence` 还原用量/名称/最后一条消息/完整性；
 * 2. 没有回执 → 证据为空，**状态仍来自日志与身份文件**（不编造、不回退读 meta）。
 *
 * 为什么第 2 条同样重要：`meta.json` 现在只剩写端，读它等于半迁移；
 * 而"读不到就当作零用量"会把未知当已知，成本与恢复结论都会静默偏掉。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Job } from "../../extensions/multi-agent/core/types.js";
import { createRunRecovery } from "../../extensions/multi-agent/store/runs.js";

function receipt(id: string, evidence: Record<string, unknown>) {
	return {
		schemaVersion: 2,
		runId: id,
		callId: `c-${id}`,
		status: "done",
		sourceStatus: "completed",
		durationMs: 4321,
		reason: "完成",
		agent: "qoder",
		commands: [{ command: "pnpm test", exitCode: 0 }],
		artifacts: [],
		artifactsEmptyReason: "x",
		noArtifactByDesign: true,
		checks: [],
		next: null,
		effectiveApprovalPolicy: "allow-all",
		evidence,
	};
}

function identity(id: string, jobId: string) {
	return { ownerPid: process.pid, attemptId: `${id}@1`, startedAt: Date.now(), status: "done", jobId };
}

test("有回执：用量/名称/最后一条消息/完整性都从 evidence 还原", (t) => {
	const root = mkdtempSync(join(tmpdir(), "receipt-evidence-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const runDir = join(root, "run-a");
	mkdirSync(runDir, { recursive: true });
	writeFileSync(join(runDir, "attempt.json"), JSON.stringify(identity("run-a", "job-a")));
	const integrity = { schemaVersion: 1, status: "completed", complete: true, partial: false, artifacts: [] };
	writeFileSync(
		join(runDir, "receipt.json"),
		JSON.stringify(
			receipt("run-a", {
				name: "迁移收口",
				usage: { input: 1200, cached: 900, output: 80, reasoning: 10 },
				credits: 3.5,
				lastMessage: "交付说明",
				integrity,
			}),
		),
	);

	const jobs = new Map<string, Job>();
	createRunRecovery(root, join(root, "codex-jobs"), undefined, new Map()).refresh(jobs);
	const recovered = jobs.get("job-a")!.results[0];
	assert.equal(recovered.name, "迁移收口");
	assert.deepEqual(recovered.usage, { input: 1200, cached: 900, output: 80, reasoning: 10 });
	assert.equal(recovered.credits, 3.5);
	assert.equal(recovered.lastMessage, "交付说明");
	assert.deepEqual(recovered.integrity, integrity);
	assert.equal(recovered.durationMs, 4321);
	assert.equal(recovered.agent, "qoder");
	assert.equal(recovered.status, "completed", "终态来自 attempt.json/日志，不来自回执");
});

test("无回执：证据为空，但归属与状态照常（不许回读 meta 补证据）", (t) => {
	const root = mkdtempSync(join(tmpdir(), "receipt-evidence-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const runDir = join(root, "run-b");
	mkdirSync(runDir, { recursive: true });
	writeFileSync(join(runDir, "attempt.json"), JSON.stringify(identity("run-b", "job-b")));
	// 故意留一份"看起来有证据"的 meta.json：它已经不是真源，读了就会污染结论
	writeFileSync(
		join(runDir, "meta.json"),
		JSON.stringify({ name: "来自 meta 的旧名", usage: { input: 999999 }, status: "failed", jobId: "job-b" }),
	);

	const jobs = new Map<string, Job>();
	createRunRecovery(root, join(root, "codex-jobs"), undefined, new Map()).refresh(jobs);
	const recovered = jobs.get("job-b")!.results[0];
	assert.equal(recovered.name, "run-b", "没有回执就用 runId，不用 meta 里的旧名");
	assert.deepEqual(recovered.usage, { input: 0, cached: 0, output: 0, reasoning: 0 }, "未知用量保持零值，不允许编造");
	assert.equal(recovered.credits, undefined, "未知成本不给数字");
	assert.equal(recovered.lastMessage, "");
	assert.equal(recovered.status, "completed", "状态来自 attempt.json（done），不来自 meta.failed");
});
