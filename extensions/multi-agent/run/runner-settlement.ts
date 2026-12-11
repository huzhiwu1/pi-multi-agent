/**
 * CLI settlement interprets the final response and persists recovery evidence.
 * Hooks run synchronously at process lifecycle boundaries so the runner can
 * retain process ownership and the orchestrator can verify the settled result.
 */
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Board, ReportEnvelope, RunResult } from "../core/types.js";
import { STRUCTURED } from "../core/config.js";
import { readSubmittedReport } from "../core/report-tool.js";
import { parseAgentReport } from "../core/report.js";
import type { AgentExit } from "../bridge/agent-spawn.js";
import type { RunnerHooks, RunnerLifecycle } from "../bridge/runner-hooks.js";
import type { BridgeEvents } from "../bridge/bridge-events.js";
import type { Questions } from "../ui/questions.js";
import { createRunner } from "../bridge/runner.js";
import { quotaFailureMessage, runError, runStatus } from "../bridge/termination.js";
import { beat, readHeartbeat, refreshRunHeartbeat } from "../store/heartbeat.js";
import { recordToolCheckpoint, updateCheckpoint } from "../store/checkpoint.js";
import {
	leaseMeta,
	loadThreads,
	readReportArtifact,
	saveThreads,
	updateMeta,
	writeReportArtifact,
	writeRunningMeta,
} from "../store/runs.js";
import { readWorkspaceChanges } from "../store/workspace-changes.js";
import { failureFeedback } from "./scheduler.js";
import { readFinalMessage } from "./validation.js";

function openRunLogs(context: RunnerLifecycle): boolean {
	const { a, result, questions } = context;
	try {
		mkdirSync(a.runDir, { recursive: true });
		const eventsPath = join(a.runDir, "events.jsonl");
		if (existsSync(eventsPath)) {
			const previous = readFileSync(eventsPath);
			context.eventBytes = previous.length;
			result.truncated = previous
				.toString("utf8")
				.split("\n")
				.some((line) => line.startsWith('{"type":"pi.truncated",'));
		}
	} catch {
		context.eventStream = undefined;
	}
	try {
		context.progressStream = createWriteStream(join(a.runDir, "progress.log"), { flags: "a" });
		writeRunningMeta(a, result.id, !!questions);
	} catch {
		context.progressStream = undefined;
		if (a.lease) {
			context.eventStream?.end();
			return false;
		}
	}
	return true;
}

function updateThreadIndex(context: RunnerLifecycle): void {
	const { a, result } = context;
	if (!result.threadId) return;
	const registry = loadThreads();
	registry[result.name] = {
		threadId: result.threadId,
		cwd: a.cwd,
		sandbox: a.sandboxLabel,
		lastActiveAt: Date.now(),
		runs: (registry[result.name]?.threadId === result.threadId ? registry[result.name].runs : 0) + 1,
	};
	saveThreads(registry);
}

function finishRun(context: RunnerLifecycle, exit: AgentExit, log: (text: string) => void, stopWatching: () => void): RunResult {
	const { a, result, started, questions, bridgeEvents, board, attempt } = context;
	context.phase = "finalizing";
	beat(a.runDir, context.phase, "validating final response and persisting artifacts");
	try {
		context.eventStream?.end();
	} catch {
		/* ignore */
	}
	result.exitCode = exit.code;
	result.durationMs = Date.now() - started;
	result.status = runStatus({ ...exit, capped: context.capped, stalled: context.stalled, turnDone: context.turnDone, agent: a.agent });
	if (a.lease && !a.lease.healthy()) {
		result.status = "failed";
		result.error = "lease persistence failed";
	}
	// 报告通道优先（ISSUES 2026-12-10）：MCP `submit_report` 落下的 report.json 是**结构化的真数据**，
	// 比从散文里抠 JSON 可靠得多。没有它才回落到老路径（散文解析 + 返工）。
	const submitted = readSubmittedReport(a.runDir);
	if (submitted) {
		result.structured = submitted;
		// 让下游（validation/spill）看到同一份文本：否则"报告里有 changedFiles"和"正文里没有"会打架。
		if (!result.lastMessage) result.lastMessage = JSON.stringify(submitted);
	} else if (!a.validation && STRUCTURED && result.lastMessage) result.structured = parseAgentReport(result.lastMessage);
	stopWatching();
	if (!questions && !bridgeEvents) board.boardDone(result.id, result.status, result.durationMs);
	const streamResponse = result.lastMessage;
	readFinalMessage(result, join(a.runDir, "last.md"), a.validation);
	questions?.finish(result, a);
	if (questions && !bridgeEvents) board.boardDone(result.id, result.status, result.durationMs);
	updateThreadIndex(context);
	log(
		`结束 status=${result.status} exit=${exit.code ?? "-"} ${Math.round((Date.now() - started) / 1000)}s${result.credits ? ` credits=${result.credits}` : ""}`,
	);
	try {
		context.progressStream?.end();
	} catch {
		/* ignore */
	}
	// 已经有更具体的原因（例如 lease persistence failed）时不要被通用文案覆盖：
	// 覆盖会让"租约写盘失败"和"CLI 退出非零"在回执里长得一模一样。
	const specificReason = result.error !== undefined;
	if (!["completed", "awaiting"].includes(result.status) && !specificReason && (!questions || !result.error))
		result.error = runError(result.status, a, exit);
	// feedback 里只有分类结果（额度/限流/传输），没有成本：无论调不调度都要算，
	// 否则 `quotaExhausted` 永远是 undefined，重试策略就看不到额度。
	// 三条来源都要参与分类：上游事件、stderr 尾部、以及**本次 turn 的失败原因**
	// （app-server 把真实原因放在 `turn.finished.reason` → `result.error`，stderr 里往往已被截断）。
	result.feedback = failureFeedback([...context.upstreamErrors, exit.stderrTail, result.error ?? ""]);
	// 额度失败要有一条像样的说明，不论后面重试几次：否则回执只剩 "failed" 或"重试 N 次后放弃"。
	// 半成品要看得见（I-033）：qoder `max_turns` 失败时文件已经写进工作区，而回执里没有改动清单，
	// 用户既不知道该不该回滚，也不知道合并时看哪些文件。agent 自报在失败路径上往往缺失，用 git 兜一层。
	if (!["completed", "awaiting"].includes(result.status) && !(result.structured?.changedFiles?.length ?? 0)) {
		const changes = readWorkspaceChanges(context.a.validation?.cwd ?? context.a.cwd);
		if (changes.length)
			result.structured = {
				...(result.structured ?? {}),
				changedFiles: changes.slice(0, 50).map((change) => ({
					path: change.path,
					summary: `（未自报；按工作区变化补录，状态 ${change.state}）`,
				})),
			};
	}
	// 分类留痕：为"为什么又重试了"这类问题留下证据（此前连续三轮只能靠猜）。
	try {
		updateMeta(context.a.runDir, { feedback: result.feedback ?? null });
	} catch {
		/* 留痕失败不影响结算 */
	}
	if (result.feedback?.quotaExhausted && !["completed", "awaiting"].includes(result.status)) result.error = quotaFailureMessage(result);
	if (attempt && !attempt.end(result)) {
		result.bridgeError = "bridge persistence failed";
		result.status = "failed";
	}
	result.integrity = persistReportArtifacts(context, streamResponse);
	writeRunReceipts(context);
	context.phase = "ended";
	beat(a.runDir, context.phase, result.status);
	return result;
}

function persistReportArtifacts(context: RunnerLifecycle, streamResponse: string): ReportEnvelope {
	const { a, result } = context;
	// Preserve legacy structured parsing; derive integrity from the authoritative text separately.
	const report = parseAgentReport(result.lastMessage) ?? {};
	// 散文答复（qoder 常见）在结构化解析时会被截断成预览（proseFallback 有上限）；
	// **产物必须是全文**，否则回执/合并看到的报告是被截过的，而用户以为完整
	// （实测：4MB 散文落成 32KB 的 report.md，readReportArtifact 与原文对不上）。
	const proseAnswer =
		typeof result.lastMessage === "string" && result.lastMessage.trimStart() && !result.lastMessage.trimStart().startsWith("{");
	const body = proseAnswer ? result.lastMessage! : typeof report.report === "string" ? report.report : result.lastMessage;
	const envelope: ReportEnvelope = {
		schemaVersion: 1,
		status: result.status,
		summary: typeof report.summary === "string" ? report.summary : result.error || `${result.name}: ${result.status}`,
		reportChars: [...body].length,
		artifacts: [],
		truncatedFields: result.truncated ? ["diagnostics.events"] : [],
		partial: true,
		complete: false,
	};
	try {
		let raw = readReportArtifact({ ...result, reportRef: undefined, integrity: undefined });
		if (raw === undefined && existsSync(join(a.runDir, "last.md"))) throw new Error("Cannot verify last.md");
		const mismatch = raw !== undefined && !!streamResponse && raw.trim() !== streamResponse.trim();
		const complete =
			["completed", "awaiting"].includes(result.status) &&
			result.exitCode === 0 &&
			context.turnDone &&
			!!result.lastMessage.trim() &&
			report.status !== "partial" &&
			!mismatch &&
			!result.bridgeError;
		if (raw === undefined && a.agent === "qoder") {
			envelope.artifacts.push(writeReportArtifact(a.runDir, "raw-response", "last.md", streamResponse, complete));
			raw = streamResponse;
		} else if (raw !== undefined) {
			// Verify/register the existing CLI file without overwriting its original bytes.
			envelope.artifacts.push(writeReportArtifact(a.runDir, "raw-response", "last.md", raw, complete, true));
		}
		if (raw === undefined || mismatch)
			envelope.artifacts.push(writeReportArtifact(a.runDir, "raw-response", "response.md", streamResponse, complete));
		envelope.artifacts.push(writeReportArtifact(a.runDir, "report", "report.md", body, complete));
		envelope.artifacts.push(
			writeReportArtifact(a.runDir, "commands", "commands.json", JSON.stringify(result.commands, null, 2), complete),
		);
		envelope.complete = complete;
		envelope.partial = !complete;
	} catch (error) {
		for (const artifact of envelope.artifacts) artifact.complete = false;
		result.bridgeError = [
			result.bridgeError,
			`report artifact persistence failed: ${error instanceof Error ? error.message : String(error)}`,
		]
			.filter(Boolean)
			.join("; ");
	}
	return envelope;
}

function writeRunReceipts(context: RunnerLifecycle): void {
	const { a, result, started, questions, toolCount } = context;
	const receipt = {
		id: result.id,
		name: result.name,
		agent: result.agent ?? a.agent,
		profile: a.profileName,
		status: result.status,
		...(questions ? { questionId: result.questionId, questionRevision: result.questionRevision, ownerPid: process.pid } : {}),
		attempts: result.attempts,
		threadId: result.threadId,
		durationMs: result.durationMs,
		// 回执是唯一真相：exitCode 必须在里面，否则从 result.json 重建 envelope 时
		// createReportEnvelope 的 `exitCode === 0` 判据失效，同一份运行会得到 complete:false（实测踩过）。
		exitCode: result.exitCode,
		usage: result.usage,
		credits: result.credits,
		tools: toolCount,
		structured: result.structured,
		error: result.error,
		integrity: result.integrity,
		truncated: result.truncated,
		bridgeError: result.bridgeError,
	};
	const meta = {
		...receipt,
		...leaseMeta(a.lease, started),
		argv: a.argv,
		cwd: a.cwd,
		commands: result.commands,
		jobId: a.jobId,
		configDir: a.configDir,
		verify: a.verify,
		exitCode: result.exitCode,
		finishedAt: new Date().toISOString(),
	};
	// Runner snapshots precede orchestrator validation/verify; neither is a merge receipt.
	for (const [file, data] of [
		["meta.json", meta],
		["result.json", receipt],
	] as const) {
		try {
			writeFileSync(join(a.runDir, file), JSON.stringify(data, null, 2));
		} catch {
			/* Preserve the existing receipt failure behavior. */
		}
	}
}

export function createRunnerSettlement(): RunnerHooks {
	return {
		open: openRunLogs,
		beat,
		refreshHeartbeat: refreshRunHeartbeat,
		readHeartbeat,
		recordCommand: recordToolCheckpoint,
		recordTool(runDir, toolCount) {
			// Preserve the tool heartbeat before recording the checkpoint so
			// recovery sees activity even if checkpoint persistence fails.
			beat(runDir, "tool", `tool ${toolCount}`);
			updateCheckpoint(runDir, { lastPhase: "tool", attempts: 1 });
		},
		recordPid(runDir, pid) {
			updateMeta(runDir, { pid });
		},
		finish: finishRun,
	};
}

// Standalone orchestrator users have no composition root, but still need
// the same recovery artifacts and report validation as app callers.
export function createSettledRunner(
	board: Board,
	events: BridgeEvents | undefined,
	questions: Questions | undefined,
	hooks = createRunnerSettlement(),
) {
	return createRunner(board, events, questions, hooks);
}
