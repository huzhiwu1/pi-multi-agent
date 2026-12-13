import assert from "node:assert/strict";
import { test } from "node:test";
import type { Job } from "../core/types.js";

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
	// 归属与运行期证据走 attempt.json（A1：jobId 写入身份文件）；meta 只剩执行证据。
	// owner 999999 不存在 → attempt 层判不出活；作业快照 status=running 是判据 3 的证据。
	writeFileSync(join(runDir, "meta.json"), JSON.stringify({ id: "run-x", status: "running", ownerPid: 999999, jobId: "job-x" }));
	writeFileSync(
		join(runDir, "attempt.json"),
		JSON.stringify({ ownerPid: 999999, attemptId: "run-x@1", startedAt: Date.now(), status: "running", jobId: "job-x" }),
	);
	mkdirSync(jobsRoot, { recursive: true });
	writeFileSync(
		join(jobsRoot, "job-x.json"),
		JSON.stringify({ schemaVersion: 1, id: "job-x", label: "x", startedAt: 1, status: "running" }),
	);

	// 显式传 runsRoot / jobsRoot + 空日志表：默认值指向真实 ~/.pi/agent，测试不能碰
	const jobs = new Map<string, Job>();
	createRunRecovery(runsRoot, jobsRoot, undefined, new Map()).refresh(jobs);
	assert.equal(jobs.get("job-x")?.status, "running", "作业还在跑 → 不能标 orphaned（否则 UI 会说'没人在跑却有作业在收尾'）");
	assert.equal(
		JSON.parse(readFileSync(join(runDir, "meta.json"), "utf8")).status,
		"running",
		"判活结论只投影到结果，不回写 meta（读时投影）",
	);
});

test("终态 run 的执行证据来自回执（meta 退役后不许回读）", async (t) => {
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
	// 契约变更（meta 退役 C1）：证据从回执读；meta 里故意留一份**过时**的数据，
	// 用来证明 refresh 不再回读它（回读就会命中这里的错误值）。
	writeFileSync(
		join(runDir, "receipt.json"),
		JSON.stringify({
			schemaVersion: 2,
			runId: "run-meta-only",
			callId: "c-run-meta-only",
			status: "done",
			sourceStatus: "completed",
			durationMs: 1,
			reason: "完成",
			commands: [],
			artifacts: [],
			artifactsEmptyReason: "x",
			noArtifactByDesign: false,
			checks: [],
			next: null,
			effectiveApprovalPolicy: "allow-all",
			evidence: { integrity, usage, credits: 2.5 },
		}),
	);
	writeFileSync(join(runDir, "meta.json"), JSON.stringify({ id: "run-meta-only", status: "failed", usage: { input: 999 } }));
	// 归属改由 attempt.json 提供（终态 = attempt.done）；分组键不再读 meta.jobId。
	writeFileSync(
		join(runDir, "attempt.json"),
		JSON.stringify({
			ownerPid: process.pid,
			attemptId: "run-meta-only@1",
			startedAt: Date.now(),
			status: "done",
			jobId: "job-meta-only",
		}),
	);

	const jobs = new Map<string, Job>();
	createRunRecovery(root, join(root, "codex-jobs"), undefined, new Map()).refresh(jobs);
	const recovered = jobs.get("job-meta-only")!.results[0];
	assert.deepEqual(recovered.integrity, integrity);
	assert.deepEqual(recovered.usage, usage);
	assert.equal(recovered.credits, 2.5);
	// structured 报告不再随证据块恢复（回执只存 reportIndex）；状态仍由 attempt/日志决定。
	assert.equal(recovered.status, "completed", "attempt.done 的终态投影为 completed");
});

test("reload 后：本进程写的 running 快照但内存无控制器 → 判孤立（页脚别再虚报）", async (t) => {
	const { createRunRecovery } = await import("./runs.js");
	const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const root = mkdtempSync(join(tmpdir(), "reload-zombie-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));

	const runsRoot = join(root, "runs");
	const jobsRoot = join(root, "codex-jobs");
	const runDir = join(runsRoot, "run-z");
	mkdirSync(runDir, { recursive: true });
	// 现场：ownerPid 就是**当前进程**（reload 前后 pid 不变），磁盘还写着 running
	writeFileSync(join(runDir, "meta.json"), JSON.stringify({ id: "run-z", status: "running", ownerPid: process.pid, jobId: "job-z" }));
	mkdirSync(jobsRoot, { recursive: true });
	writeFileSync(
		join(jobsRoot, "job-z.json"),
		JSON.stringify({ schemaVersion: 1, id: "job-z", label: "z", startedAt: 1, status: "running", ownerPid: process.pid }),
	);
	const recovery = createRunRecovery(runsRoot, jobsRoot, undefined, new Map());
	// 传空 map = 内存里没有任何控制器（这就是 reload 之后的状态）
	const jobs = new Map<string, Job>();
	recovery.refresh(jobs);
	assert.equal(jobs.get("job-z")?.status, "orphaned", "本进程却没有控制器 = 本会话没在跑");

	// 反向：内存里有控制器（真在跑）时不许误判
	const recovery2 = createRunRecovery(runsRoot, jobsRoot, undefined, new Map());
	const live = new Map<string, { abort?: () => void; status?: string }>([["job-z", { abort: () => {} }]]);
	recovery2.refresh(live as never);
	assert.equal(live.get("job-z")?.status, "running", "真在跑的作业不许被标孤立");
});
