import type { Questions } from "../ui/questions.js";
import type { Board, ReportEnvelope, RunResult, SpawnArgs } from "../core/types.js";
import type { BridgeEvents } from "./bridge-events.js";
import type { AgentExit } from "./agent-spawn.js";
import type { StreamEffect } from "./qoder-events.js";
import { readFinalMessage } from "../run/validation.js";
import { failureFeedback } from "../run/scheduler.js";
import { basename, join } from "node:path";
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { STRUCTURED } from "../core/config.js";
import { parseAgentReport } from "../ui/report.js";
import {
	leaseMeta,
	loadThreads,
	readReportArtifact,
	saveThreads,
	updateMeta,
	writeReportArtifact,
	writeRunningMeta,
} from "../store/runs.js";
import { discoverBins, formatAgentTarget, resolveBin } from "../core/agents-config.js";
import { createAgentSpawn } from "./agent-spawn.js";
import { writeRunEvent } from "./event-log.js";
import { parseCodexStream } from "./codex-stream.js";
import { parseQoderStream } from "./qoder-stream.js";
import { logPrivateTransportDetail, runError, runStatus, shouldStallRun } from "./termination.js";
import { beat, readHeartbeat, refreshRunHeartbeat } from "../store/heartbeat.js";
import { recordToolCheckpoint, updateCheckpoint } from "../store/checkpoint.js";
export { isTransportFailure } from "./termination.js";


interface RunnerDependencies {
	board: Board;
	bridgeEvents?: BridgeEvents;
	questions?: Questions;
}
interface RunContext extends RunnerDependencies {
	a: SpawnArgs;
	result: RunResult;
	started: number;
	attempt?: ReturnType<BridgeEvents["start"]>;
	upstreamErrors: unknown[];
	eventBytes: number;
	/** 已经轮转出的分段数；用于超出 MAX_EVENT_SEGMENTS 时丢最老段 */
	eventSegments: number;
	eventStream?: ReturnType<typeof createWriteStream>;
	progressStream?: ReturnType<typeof createWriteStream>;
	toolCount: number;
	lastActivityAt: number;
	stalled: boolean;
	capped: boolean;
	turnDone: boolean;
	phase: "spawn" | "thinking" | "tool" | "finalizing" | "ended";
	streamResponse?: string;
	watch?: NodeJS.Timeout;
}

function createRunContext(a: SpawnArgs, dependencies: RunnerDependencies): RunContext {
	const started = Date.now();
	const id = basename(a.runDir);
	const result: RunResult = {
		id,
		name: a.label,
		status: "failed",
		exitCode: null,
		durationMs: 0,
		usage: { input: 0, cached: 0, output: 0, reasoning: 0 },
		commands: [],
		messages: [],
		lastMessage: "",
		runDir: a.runDir,
		truncated: false,
		agent: a.agent,
	};
	const attempt = dependencies.bridgeEvents?.start({
		runId: id,
		runDir: a.runDir,
		batchId: a.batchId,
		agent: a.agent,
		label: a.label,
		modelSpec: a.modelSpec,
		profileName: a.profileName,
	});
	if (attempt) result.attemptId = attempt.attemptId;
	return {
		...dependencies,
		a,
		result,
		started,
		attempt,
		upstreamErrors: [],
		eventBytes: 0,
		eventSegments: 0,
		toolCount: 0,
		lastActivityAt: Date.now(),
		stalled: false,
		capped: false,
		turnDone: false,
		phase: "spawn",
	};
}

function openRunLogs(context: RunContext): boolean {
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

function writeEvent(context: RunContext, line: string): void {
	writeRunEvent(context, line);
}

function logLine(context: RunContext, text: string): void {
	const one = text.replace(/\s+/g, " ").trim().slice(0, 200);
	const stamp = new Date().toTimeString().slice(0, 8);
	try {
		context.progressStream?.write(`[${stamp}] ${one}\n`);
	} catch {
		/* ignore */
	}
	if (context.attempt) context.attempt.progress(one, context.toolCount);
	else context.board.boardAction(context.result.id, one, context.toolCount);
}

function attachProgress(context: RunContext): void {
	const { a, bridgeEvents, board, result } = context;
	if (!bridgeEvents)
		board.boardAdd(
			result.id,
			a.agent,
			a.label,
			formatAgentTarget(a.agent, {
				profile: a.profileName,
				model: a.modelSpec?.model,
				effort: a.modelSpec?.effort,
				configDir: a.configDir,
			}),
		);
	const previous = a.onProgress;
	a.onProgress = (text) => {
		logLine(context, text);
		if (!bridgeEvents) previous?.(text);
		else {
			try {
				previous?.(text);
			} catch {
				/* Optional UI progress callback. */
			}
		}
	};
}

function capCheck(context: RunContext, kill: () => void): void {
	const { a, toolCount } = context;
	if (!((a.reportOnly ? toolCount > 0 : a.maxTools && toolCount > a.maxTools) && !context.capped)) return;
	context.capped = true;
	logLine(context, `工具调用超过上限 ${a.maxTools} 次 → 中止（回收半成品）`);
	kill();
}

function applyEffect(context: RunContext, effect: StreamEffect, kill: () => void): void {
	const { result, a } = context;
	switch (effect.type) {
		case "message":
			result.messages.push(effect.text);
			if (effect.final) result.lastMessage = effect.text;
			break;
		case "lastMessage":
			result.lastMessage = effect.text;
			break;
		case "error":
			result.error = effect.text;
			logPrivateTransportDetail(context.progressStream, effect.text);
			break;
		case "command": {
			result.commands.push(effect.command);
			recordToolCheckpoint(context.a.runDir, context.phase, effect.command.command.trim());
			break;
		}
		case "credits":
			result.credits = effect.value;
			break;
		case "progress":
			a.onProgress?.(effect.text);
			break;
		case "log":
			logLine(context, effect.text);
			break;
		case "tool":
			context.toolCount++;
			context.phase = "tool";
			beat(context.a.runDir, context.phase, `tool ${context.toolCount}`);
			updateCheckpoint(context.a.runDir, { lastPhase: context.phase, attempts: 1 });
			capCheck(context, kill);
			break;
	}
}

function onLine(context: RunContext, line: string, kill: () => void): void {
	if (!line.trim()) return;
	context.lastActivityAt = Date.now();
	context.phase = refreshRunHeartbeat(context.a.runDir, context.phase, line);
	writeEvent(context, line);
	const { a, result } = context;
	const update = a.agent === "qoder" ? parseQoderStream(line, result) : parseCodexStream(line, result, a.reportOnly);
	if (a.trackAdmission && update.upstreamError) context.upstreamErrors.push(update.upstreamError);
	result.threadId = update.threadId;
	result.usage = update.usage;
	context.turnDone ||= update.turnDone;
	for (const effect of update.effects) applyEffect(context, effect, kill);
	if (a.agent === "qoder") {
		context.toolCount = result.commands.length;
		capCheck(context, kill);
	}
}

function updateThreadIndex(context: RunContext): void {
	const { a, result } = context;
	if (!result.threadId) return;
	const registry = loadThreads();
	registry[result.name] = { threadId: result.threadId, cwd: a.cwd, sandbox: a.sandboxLabel, lastActiveAt: Date.now(), runs: (registry[result.name]?.threadId === result.threadId ? registry[result.name].runs : 0) + 1 };
	saveThreads(registry);
}

function finishRun(context: RunContext, exit: AgentExit): RunResult {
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
	if (!a.validation && STRUCTURED && result.lastMessage) result.structured = parseAgentReport(result.lastMessage);
	if (context.watch) clearInterval(context.watch);
	if (!questions && !bridgeEvents) board.boardDone(result.id, result.status, result.durationMs);
	context.streamResponse = result.lastMessage;
	readFinalMessage(result, join(a.runDir, "last.md"), a.validation);
	questions?.finish(result, a);
	if (questions && !bridgeEvents) board.boardDone(result.id, result.status, result.durationMs);
	updateThreadIndex(context);
	logLine(
		context,
		`结束 status=${result.status} exit=${exit.code ?? "-"} ${Math.round((Date.now() - started) / 1000)}s${result.credits ? ` credits=${result.credits}` : ""}`,
	);
	try {
		context.progressStream?.end();
	} catch {
		/* ignore */
	}
	if (!["completed", "awaiting"].includes(result.status) && (!questions || !result.error))
		result.error = runError(result.status, a, exit);
	if (a.trackAdmission) result.feedback = failureFeedback([...context.upstreamErrors, exit.stderrTail]);
	if (attempt && !attempt.end(result)) {
		result.bridgeError = "bridge persistence failed";
		result.status = "failed";
	}
	result.integrity = persistReportArtifacts(context);
	writeRunReceipts(context);
	context.phase = "ended";
	beat(a.runDir, context.phase, result.status);
	return result;
}

function persistReportArtifacts(context: RunContext): ReportEnvelope {
	const { a, result, streamResponse = "" } = context;
	// Preserve legacy structured parsing; derive integrity from the authoritative text separately.
	const report = parseAgentReport(result.lastMessage) ?? {};
	const body = typeof report.report === "string" ? report.report : result.lastMessage;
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

function writeRunReceipts(context: RunContext): void {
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

function watchActivity(context: RunContext, child: ReturnType<typeof createAgentSpawn>): void {
	context.watch = setInterval(() => {
		if (child.settled) return;
		if (existsSync(context.a.argv[context.a.argv.indexOf("-o") + 1] ?? "")) {
			context.phase = "finalizing";
			beat(context.a.runDir, context.phase, "output file exists; waiting for final receipt");
		}
		const now = Date.now();
		const silentMs = now - context.lastActivityAt;
		if (shouldStallRun(now, context.lastActivityAt, readHeartbeat(context.a.runDir)) && !context.stalled) {
			context.stalled = true;
			logLine(context, `静默 ${Math.round(silentMs / 1000)}s → 中止（可能是上游卡住/网络断）`);
			child.kill();
		}
	}, 10_000);
	context.watch.unref?.();
}

function launchAgent(context: RunContext, child: ReturnType<typeof createAgentSpawn>): void {
	const { a, result } = context;
	const bin = resolveBin(a.agent, a.binPath);
	if (!bin) {
		result.error = `找不到 ${a.agent} 的可执行文件。三种办法：① 在 PATH 里装好（\`command -v ${a.agent === "qoder" ? "qoderclicn" : "codex"}\` 能通）；② \`/agent-bin ${a.agent} <绝对路径>\` 存进 ~/.pi/agent/agents.json；③ 设环境变量 ${a.agent === "qoder" ? "PI_QODER_BIN" : "PI_CODEX_BIN"}。探测到的候选：${discoverBins(a.agent).join(" | ") || "无"}`;
		child.finish(null);
		return;
	}
	const envExtra = a.envExtra ?? {};
	const env =
		Object.keys(envExtra).length || (a.configDir && a.agent === "codex")
			? { ...process.env, ...envExtra, ...(a.configDir && a.agent === "codex" ? { CODEX_HOME: a.configDir } : {}) }
			: undefined;
	child.start({ bin, argv: a.argv, cwd: a.cwd, env, promptViaStdin: a.promptViaStdin, prompt: a.prompt });
}

function runCodex(a: SpawnArgs, dependencies: RunnerDependencies): Promise<RunResult> {
	const context = createRunContext(a, dependencies);
	const { result, bridgeEvents, questions } = context;
	if (bridgeEvents && !bridgeEvents.healthy()) return Promise.resolve({ ...result, bridgeError: "bridge persistence failed" });
	if (!openRunLogs(context)) return Promise.resolve({ ...result, error: "run metadata persistence failed" });
		beat(a.runDir, "spawn", "waiting for agent process");
	context.lastActivityAt = Date.now();
	attachProgress(context);
	return new Promise<RunResult>((done) => {
		const child = createAgentSpawn({
			timeoutMs: a.timeoutMs,
			signal: a.signal,
			onLine: (line) => onLine(context, line, () => child.kill()),
			onFinish: (exit) => done(finishRun(context, exit)),
			onLaunching: () => a.lease?.launching(),
			onSpawned: (process) => {
				beat(a.runDir, "spawn", `process ${process.pid}`);
				if (a.lease) {
					try {
						a.lease.spawned(process.pid);
					} catch {
						process.kill("SIGKILL");
					}
				}
				if (questions || a.lease) updateMeta(a.runDir, { pid: process.pid });
			},
			onSpawnFailed: () => a.lease?.spawnFailed(),
			onError: (error, phase) => {
				const message = error instanceof Error ? error.message : String(error);
			logPrivateTransportDetail(context.progressStream, message);
				result.error = phase === "launch" ? `启动 ${a.agent} 失败：${message}` : `spawn ${a.agent} 错误：${message}`;
			},
		});
		watchActivity(context, child);
		launchAgent(context, child);
	});
}

export function createRunner(board: Board, bridgeEvents?: BridgeEvents, questions?: Questions) {
	return { runCodex: (a: SpawnArgs) => runCodex(a, { board, bridgeEvents, questions }) };
}
