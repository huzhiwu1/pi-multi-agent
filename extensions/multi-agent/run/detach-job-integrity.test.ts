import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RunResult } from "../core/types.js";

const agentDirectory = mkdtempSync(join(tmpdir(), "detached-integrity-agent-"));
process.env.PI_AGENT_DIR = agentDirectory;
process.env.PI_CODEX_RUNS_DIR = join(agentDirectory, "runs");
process.env.PI_CODEX_WORKTREE_DIR = join(agentDirectory, "worktrees");
after(() => rmSync(agentDirectory, { recursive: true, force: true }));
const { createExtensionState } = await import("../app/state.js");
const { readReportArtifact, writeReportArtifact } = await import("../store/runs.js");
const { skipResult, summarize } = await import("../ui/report.js");
const { questionJobStatus } = await import("../ui/questions.js");
const { startDetachedJob } = await import("./detach-job.js");

function detachedReport(context: TestContext, completed = true): RunResult {
	const runDir = mkdtempSync(join(tmpdir(), "detached-integrity-"));
	context.after(() => rmSync(runDir, { recursive: true, force: true }));
	const body = "后台报告中段证据与结尾风险😀".repeat(1000);
	const status = completed ? "completed" : "failed";
	return {
		...skipResult("detached-integrity", ""),
		id: "detached-integrity",
		runDir,
		status,
		exitCode: completed ? 0 : 1,
		structured: { status: "completed", summary: "完整摘要", report: body },
		integrity: {
			schemaVersion: 1,
			status,
			summary: "完整摘要",
			reportChars: [...body].length,
			artifacts: [writeReportArtifact(runDir, "report", "report.md", body, completed)],
			truncatedFields: [],
			partial: !completed,
			complete: completed,
		},
	};
}

async function runDetached(result: RunResult, wakeOn: string, idle: boolean) {
	const entries: any[] = [];
	const messages: any[] = [];
	const state = createExtensionState();
	state.lastCtx = { isIdle: () => idle } as ExtensionContext;
	let finishNotification!: () => void;
	const notified = new Promise<void>((resolve) => {
		finishNotification = resolve;
	});
	const pi = {
		appendEntry: (_kind: string, entry: unknown) => entries.push(entry),
		sendMessage: (message: unknown, options: unknown) => {
			messages.push({ message, options });
			finishNotification();
		},
	} as unknown as ExtensionAPI;
	const started = startDetachedJob({
		pi,
		state,
		agent: "qoder",
		opts: { task: "render detached evidence", wakeOn },
		startedAt: Date.now(),
		hasTask: true,
		hasTasks: false,
		runBatch: async () => [result],
		runOptions: {},
		// 存档卡：本用例只关心作业终态与快照，卡片用空实现（插卡行为由 run-card/tools 的用例覆盖）。
		archiveCard: () => {},
		summarize,
		questionJobStatus,
	});
	await notified;
	return { entries, messages, state, started };
}

for (const wakeOn of ["fail", "done", "never"])
	for (const idle of [true, false])
		for (const completed of [true, false]) {
			test(`detached renderer shares archive/notification receipts for wakeOn=${wakeOn}, idle=${idle}, completed=${completed}`, async (context) => {
				const result = detachedReport(context, completed);
				const before = structuredClone(result);
				const { entries, messages, state, started } = await runDetached(result, wakeOn, idle);
				assert.equal(entries.length, 1);
				assert.equal(messages.length, 1);
				const sent = messages[0].message;
				assert.equal(entries[0].text, sent.content[0].text);
				assert.deepEqual(entries[0].results, sent.details.results);
				const envelope = entries[0].results[0].integrity;
				assert.equal(envelope.summary, "完整摘要");
				assert.equal(envelope.complete, completed);
				assert.equal(envelope.partial, !completed);
				assert.ok(envelope.truncatedFields.includes("presentation.report"));
				assert.ok(entries[0].text.includes(result.integrity!.artifacts[0].path));
				assert.ok(!entries[0].text.includes("last.md"));
				assert.ok(!entries[0].text.includes("[truncated"));
				assert.equal(readReportArtifact(result), result.structured!.report);
				// 语义变更（2026-12-10）：只有 `never` 不唤醒，其余一律唤醒。
				// 原因：`fail` 让成功时不叫醒模型，它就会自己 sleep 等（真机白烧 3m50s）。
				const shouldWake = wakeOn !== "never";
				assert.deepEqual(
					messages[0].options,
					!shouldWake ? { deliverAs: "nextTurn" } : idle ? { triggerTurn: true } : { deliverAs: "followUp" },
				);
				assert.equal(state.jobs.get(started.details.jobId)!.status, completed ? "done" : "failed");
				assert.deepEqual(result, before);
			});
		}

test("detached archival retains the only received body when no artifact exists", async (context) => {
	const result = detachedReport(context);
	rmSync(result.integrity!.artifacts[0].path);
	const { entries, messages } = await runDetached(result, "done", true);
	assert.ok(entries[0].text.includes(result.structured!.report));
	assert.match(entries[0].text, /报告产物缺失或核验失败/);
	assert.equal(entries[0].results[0].integrity.complete, false);
	assert.equal(entries[0].results[0].integrity.artifacts.length, 0);
	assert.deepEqual(entries[0].results, messages[0].message.details.results);
});

test("detached rejection archives the error without inventing a run reference", async () => {
	const state = createExtensionState();
	const entries: any[] = [];
	let finishNotification!: () => void;
	const notified = new Promise<void>((resolve) => {
		finishNotification = resolve;
	});
	const messages: any[] = [];
	startDetachedJob({
		pi: {
			appendEntry: (_kind: string, entry: unknown) => entries.push(entry),
			sendMessage: (message: unknown) => {
				messages.push(message);
				finishNotification();
			},
		} as unknown as ExtensionAPI,
		state,
		agent: "codex",
		opts: { task: "reject before a result" },
		startedAt: Date.now(),
		hasTask: true,
		hasTasks: false,
		runBatch: async () => {
			throw new Error("local rejection before results");
		},
		runOptions: {},
		// 存档卡：本用例只关心作业终态与快照，卡片用空实现（插卡行为由 run-card/tools 的用例覆盖）。
		archiveCard: () => {},
		summarize,
		questionJobStatus,
	});
	await notified;
	assert.match(entries[0].text, /local rejection before results/);
	assert.ok(!entries[0].text.includes("last.md"));
	assert.ok(!messages[0].content[0].text.includes("codex-runs/<run>"));
});
