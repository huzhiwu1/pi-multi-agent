import type { Questions } from "../ui/questions.js";
import type { Board, RunResult, SpawnArgs } from "../core/types.js";
import type { BridgeEvents } from "./bridge-events.js";
import type { StreamEffect } from "./qoder-events.js";
import { basename } from "node:path";
import { existsSync } from "node:fs";
import { discoverBins, formatAgentTarget, resolveBin } from "../core/agents-config.js";
import { createAgentSpawn } from "./agent-spawn.js";
import { writeRunEvent } from "./event-log.js";
import { parseCodexStream } from "./codex-stream.js";
import { parseQoderStream } from "./qoder-stream.js";
import { logPrivateTransportDetail, shouldStallRun } from "./termination.js";
import type { RunnerHooks, RunnerLifecycle } from "./runner-hooks.js";
export { isTransportFailure } from "./termination.js";

interface RunnerDependencies {
	board: Board;
	bridgeEvents?: BridgeEvents;
	questions?: Questions;
	hooks: RunnerHooks;
}

interface RunContext extends RunnerLifecycle {
	hooks: RunnerHooks;
	lastActivityAt: number;
	watch?: NodeJS.Timeout;
}

// Attempt creation must precede opening run logs so result artifacts can
// retain the same attempt identity even when opening metadata fails.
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
		// runner 是 exec 路径；显式写出来，否则 board 行会缺传输而页脚不敢标能力。
		transport: "exec",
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

// Preserve the same clipped progress text for UI notifications and logs.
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
			context.hooks.recordCommand(a.runDir, context.phase, effect.command.command.trim());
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
			context.hooks.recordTool(a.runDir, context.toolCount);
			capCheck(context, kill);
			break;
	}
}

// Heartbeat sees every nonblank line, including output the parser cannot use.
function onLine(context: RunContext, line: string, kill: () => void): void {
	if (!line.trim()) return;
	context.lastActivityAt = Date.now();
	context.phase = context.hooks.refreshHeartbeat(context.a.runDir, context.phase, line);
	writeRunEvent(context, line);
	const { a, result } = context;
	const update = a.agent === "qoder" ? parseQoderStream(line, result) : parseCodexStream(line, result, a.reportOnly);
	// 上游错误**始终**收集：额度/限流分类要用它决定"要不要重试"，
	// 而重试策略与调度器开关无关（实测：两个开关都关时，额度失败照样重试三次）。
	if (update.upstreamError) context.upstreamErrors.push(update.upstreamError);
	result.threadId = update.threadId;
	result.usage = update.usage;
	context.turnDone ||= update.turnDone;
	for (const effect of update.effects) applyEffect(context, effect, kill);
	if (a.agent === "qoder") {
		context.toolCount = result.commands.length;
		capCheck(context, kill);
	}
}

// A written output file may precede process exit while the CLI finalizes.
function watchActivity(context: RunContext, child: ReturnType<typeof createAgentSpawn>): void {
	context.watch = setInterval(() => {
		if (child.settled) return;
		if (existsSync(context.a.argv[context.a.argv.indexOf("-o") + 1] ?? "")) {
			context.phase = "finalizing";
			context.hooks.beat(context.a.runDir, context.phase, "output file exists; waiting for final receipt");
		}
		const now = Date.now();
		const silentMs = now - context.lastActivityAt;
		if (shouldStallRun(now, context.lastActivityAt, context.hooks.readHeartbeat(context.a.runDir)) && !context.stalled) {
			context.stalled = true;
			logLine(context, `静默 ${Math.round(silentMs / 1000)}s → 中止（可能是上游卡住/网络断）`);
			child.kill();
		}
	}, 10_000);
	context.watch.unref?.();
}

// Resolve the executable before start so missing binaries use the normal
// child-finish path and still receive a settled result.
function launchAgent(context: RunContext, child: ReturnType<typeof createAgentSpawn>): void {
	const { a, result } = context;
	const bin = resolveBin(a.agent, a.binPath);
	if (!bin) {
		result.error = `找不到 ${a.agent} 的可执行文件。三种办法：① 在 PATH 里装好（\`command -v ${a.agent === "qoder" ? "qoderclicn" : "codex"}\` 能通）；② \`/agent bin ${a.agent} <绝对路径>\` 存进 ~/.pi/agent/agents.json；③ 设环境变量 ${a.agent === "qoder" ? "PI_QODER_BIN" : "PI_CODEX_BIN"}。探测到的候选：${discoverBins(a.agent).join(" | ") || "无"}`;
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
	if (!context.hooks.open(context)) return Promise.resolve({ ...result, error: "run metadata persistence failed" });
	context.hooks.beat(a.runDir, "spawn", "waiting for agent process");
	context.lastActivityAt = Date.now();
	attachProgress(context);
	return new Promise<RunResult>((done) => {
		const child = createAgentSpawn({
			timeoutMs: a.timeoutMs,
			signal: a.signal,
			onLine: (line) => onLine(context, line, () => child.kill()),
			onFinish: (exit) =>
				done(
					context.hooks.finish(
						context,
						exit,
						(text) => logLine(context, text),
						() => {
							if (context.watch) clearInterval(context.watch);
						},
					),
				),
			// Lease transitions remain next to process ownership so a failed PID
			// registration can terminate the child before it escapes supervision.
			onLaunching: () => a.lease?.launching(),
			onSpawned: (process) => {
				context.hooks.beat(a.runDir, "spawn", `process ${process.pid}`);
				if (a.lease) {
					try {
						a.lease.spawned(process.pid);
					} catch {
						process.kill("SIGKILL");
					}
				}
				if (questions || a.lease) context.hooks.recordPid(a.runDir, process.pid);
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

export function createRunner(board: Board, bridgeEvents: BridgeEvents | undefined, questions: Questions | undefined, hooks: RunnerHooks) {
	return { runCodex: (a: SpawnArgs) => runCodex(a, { board, bridgeEvents, questions, hooks }) };
}
