import { mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { DelegationPreflightOptions } from "../../core/brief-lint.js";
import { formatAgentTarget, resolveBin } from "../../core/agents-config.js";
import type { PreparedQoderMcp } from "../../core/mount.js";
import { STRUCTURED } from "../../core/config.js";
import { reportServerMount } from "../../bridge/report-mcp.js";
import type { Board, RunResult, SpawnArgs, TaskSpec } from "../../core/types.js";
import { cancellationReason } from "../../bridge/termination.js";
import { writeRunEvent } from "../../bridge/event-log.js";
import { noteRunEnded, noteRunResumeId, noteRunStarted } from "../../core/active-runs.js";
import { loadCodexSdk, runCodexSdk } from "../../bridge/sdk-codex.js";
import { loadQoderSdk, runQoderSdk } from "../../bridge/sdk-qoder.js";
import { AppServerExitError, releaseThread, runAppServerTurn, startAppServer, steerTurn } from "../../bridge/app-server.js";
import { appServerConnectionKey, type AppServerPool } from "../../bridge/app-server-pool.js";
import { eventToolCommand } from "../../bridge/state-machine.js";
import { appServerLaunch, selectTransport, type Sandbox, type SdkRunSpec, type TransportOptions } from "../../bridge/transport.js";
import { loadThreads, saveThreads, updateMeta, writeReportArtifact, writeRunningMeta } from "../../store/runs.js";
import { parseAgentReport } from "../../core/report.js";
import { skipResult } from "../report.js";
import { readFinalMessage } from "../validation.js";
import type { LiveSession } from "../../bridge/live-sessions.js";

type EventTransport = "sdk-codex" | "sdk-qoder" | "app-server";
type SdkLoaders = Pick<TransportOptions, "loadCodex" | "loadQoder">;
type AttemptContext = {
	spec: TaskSpec & DelegationPreflightOptions;
	resume?: string;
	forkFrom?: string;
	liveSession?: LiveSession;
	appServerPool?: AppServerPool;
	board?: Board;
	onPromptAccepted?: () => void;
};
type MountedAttempt = SpawnArgs & { mountedMcp?: PreparedQoderMcp };
type SdkAttemptOptions = MountedAttempt &
	AttemptContext &
	SdkLoaders & {
		transport: EventTransport;
		sandbox: Sandbox;
		appServer?: TransportOptions["appServer"];
	};
const turnStatuses = { done: "completed", failed: "failed", blocked: "skipped" } as const;
function fallbackReason(spawn: SpawnArgs, context: AttemptContext, env: NodeJS.ProcessEnv, transport: EventTransport): string | undefined {
	// 只保留「SDK 真的没有等价字段」的回退；其余一律走适配器映射（见 SPEC-014 能力表）。
	// app-server 能自己 resume（且会先 thread/unsubscribe 释放 writer）；SDK 的续跑语义
	// 不保证能把答复插进原会话，仍退回 exec。早先这里一律退回 exec，结果 exec 去 resume
	// 正好撞上常驻 daemon 持有的 writer——answering 每次都 ad-store conflict（实测）。
	if (context.spec.answer && transport !== "app-server" && transport !== "sdk-qoder")
		return `${transport} cannot resume an interactive answer`;
	if (spawn.reportOnly) return `${transport} cannot enforce text-only report repair`;
	if (transport === "app-server") {
		if (context.spec.maxTools) return "app-server has no tool-call limit (exec only)";
		return undefined;
	}
	if (spawn.agent === "codex") {
		// codex-sdk 只有 startThread/resumeThread，没有 fork；也没工具调用上限。
		if (context.forkFrom || (spawn.planOnly && context.resume)) return "codex-sdk has no fork (app-server only)";
		// The profile’s choice of CLI binary must take effect even when the SDK loads.
		if (spawn.binPath || env.PI_CODEX_BIN) return "codex-sdk cannot use a custom CLI binary";
		// Transport selection must preserve the caller’s tool cap.
		if (context.spec.maxTools) return "codex-sdk has no tool-call limit (exec only)";
		return undefined;
	}
	// qoder：resume / forkSession / env / settings / extraArgs / allowedTools / maxTurns 都有对应字段，
	// 只读也能靠 allowedTools 白名单表达，所以这里没有需要回退的条件。
	return undefined;
}
export async function runSelectedAttempt(
	spawn: MountedAttempt,
	context: AttemptContext,
	runCodex: (spawn: SpawnArgs) => Promise<RunResult>,
	options: Omit<TransportOptions, "agent"> & { loginSkipped?: boolean } = {},
): Promise<RunResult> {
	const env = options.env ?? process.env;
	const transport = context.spec.transport ?? options.transport;
	const exec = async (reason?: string): Promise<RunResult> => {
		const result = await runCodex(spawn);
		// Exec exposes no input acknowledgement. A successful result or actual response
		// establishes delivery, while a bare failed launch cannot establish it.
		if (result.status === "completed" || result.status === "awaiting" || result.messages.length || result.commands.length)
			context.onPromptAccepted?.();
		const reasonForCancellation = cancellationReason(result.status, spawn.signal);
		if (reasonForCancellation !== undefined) result.cancelReason ??= reasonForCancellation;
		// Selection owns the actual transport even when the exec adapter returns no metadata.
		result.transport = "exec";
		if (options.loginSkipped === true) result.loginSkipped = true;
		if (reason !== undefined) result.transportFallback = reason;
		return result;
	};
	let codex: ReturnType<typeof loadCodexSdk> | undefined;
	let qoder: ReturnType<typeof loadQoderSdk> | undefined;
	const loadCodex = () =>
		(codex ??= (options.loadCodex ?? loadCodexSdk)({
			...(spawn.configDir || spawn.envExtra
				? {
						env: {
							...Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
							...spawn.envExtra,
							...(spawn.configDir ? { CODEX_HOME: spawn.configDir } : {}),
						},
					}
				: {}),
		}));
	const loadQoder = () => (qoder ??= (options.loadQoder ?? loadQoderSdk)());
	// Reuse the launch that passed the probe because the mounted home selects the account.
	const appServer =
		spawn.agent === "codex" && (!transport || transport === "app-server")
			? (options.appServer ?? appServerLaunch(spawn, env))
			: undefined;
	const selected = await selectTransport({
		...options,
		agent: spawn.agent,
		env: { ...env, ...spawn.envExtra },
		transport,
		loadCodex,
		loadQoder,
		appServer,
		extraWriteRoots: spawn.extraWriteRoots,
		sharedLeases: spawn.lease ? true : options.sharedLeases,
	});
	if (selected.name === "exec") return exec(selected.reason);
	// The exec runner owns BLOCKED registration, so automatic selection preserves /codex answer.
	// 之前这里一律降级 exec（当时认为 SDK 无法把答复插回原会话）。exec 是一次性进程，
	// 丢掉常驻的热启动与插话能力；qoder SDK 的 options.resume 与 codex app-server 同理，
	// 允许它保留常驻，只有真正不支持 resume 的传输才降级。
	// 只有真正不支持 resume 的传输才降级：app-server 与 sdk-qoder 都能把答复插回原会话
	// （编排行也补了 questions.finish，blocked 不会直接变 failed）。
	if (!transport && spawn.questionTask && selected.name !== "sdk-qoder" && selected.name !== "app-server")
		return exec("互动问答需要 exec");
	const sandbox =
		spawn.planOnly || spawn.sandboxLabel === "read-only" ? "read" : spawn.sandboxLabel === "danger-full-access" ? "full" : "workspace";
	const reason = fallbackReason(spawn, context, env, selected.name);
	if (reason) return exec(reason);
	const { skills, mcp, requiredFlags } = context.spec;
	const unsupported = [...(skills?.length ? ["skills 注入"] : []), ...(mcp?.length ? ["MCP 注入"] : []), ...(requiredFlags ?? [])];
	if (unsupported.length) {
		if (!transport && !skills?.length && !mcp?.length) return exec(`${selected.name} 不支持要求的 CLI 参数：${unsupported.join("、")}`);
		return skipResult(spawn.label, `${selected.name} 不支持派发要求 ${unsupported.join("、")}，请调整要求或显式选择 exec。`);
	}

	const { result, initializationFailed, mayHaveRun } = await runSdkAttempt({
		...spawn,
		...context,
		sandbox,
		transport: selected.name,
		loadCodex,
		loadQoder,
		appServer,
	});
	// Limit retry to bridge failures so task failures and cancellations keep their outcome.
	// 且**只在"确定没跑到"时才允许回退**：SDK/app-server 已经开了会话再回退 exec，
	// 等于把同一个任务（可能已产生写副作用）再跑一遍——RFC 9110 对非幂等请求的自动重试也是这个口径。
	if (
		result.status === "failed" &&
		result.bridgeError &&
		!spawn.reportOnly &&
		!spawn.signal?.aborted &&
		!mayHaveRun &&
		(selected.name !== "app-server" || initializationFailed)
	)
		return exec(result.bridgeError);
	return result;
}

export async function runSdkAttempt(
	options: SdkAttemptOptions,
): Promise<{ result: RunResult; transport: EventTransport; initializationFailed?: boolean; mayHaveRun?: boolean }> {
	const { agent, cwd, runDir, label, signal, transport } = options;
	const started = Date.now();
	let appServerConnection: Awaited<ReturnType<typeof startAppServer>> | undefined;
	const transportLabel = transport === "app-server" ? transport : "SDK";
	const result: RunResult = {
		id: basename(runDir),
		name: label,
		agent,
		transport,
		runDir,
		status: "failed",
		exitCode: null,
		durationMs: 0,
		truncated: false,
		usage: { input: 0, cached: 0, output: 0, reasoning: 0 },
		commands: [],
		messages: [],
		lastMessage: "",
	};
	const log = { a: { runDir }, result, eventBytes: 0, eventSegments: 0 };
	// 登记"此刻在跑"：Pi 退出时要据此把它标成 interrupted（用户选的是"退出即作废"而不是重连）
	noteRunStarted({
		runDir,
		agent: agent as "codex" | "qoder",
		resume: options.resume,
		profileName: options.profileName,
		startedAt: Date.now(),
	} as never);
	const stop = new AbortController();
	const abort = () => stop.abort(signal?.reason);
	let timer: ReturnType<typeof setTimeout> | undefined;
	let cancellation: Promise<void> | undefined;
	let cancel: (() => Promise<void>) | undefined;
	let close: (() => void) | undefined;
	let detachSteering: (() => void) | undefined;
	let timedOut = false;
	let initializationFailed = false;
	// 上游是否可能已经开始执行任务（拿到 session 后即为真）
	let mayHaveRun = false;
	const cancelSession = () => {
		detachSteering?.();
		// Open and abort can race. Both paths share the interrupt so the query sees it once.
		if (cancel && !cancellation)
			cancellation = cancel().catch(() => {
				close?.();
			});
		return cancellation;
	};
	stop.signal.addEventListener("abort", cancelSession, { once: true });

	/**
	 * 任务已经跑完之后的落盘（产物、报告、会话索引）。
	 *
	 * 必须与"传输失败"分开：这里的错误**不能**标 bridgeError，否则上层会以为传输挂了而回退 exec，
	 * 把一个已经执行过的任务再跑一遍（真实事故：写产物失败 → 重复派发 → 双倍额度）。
	 */
	const persistOutcome = () => {
		try {
			if (result.lastMessage) {
				const artifact = writeReportArtifact(runDir, "raw-response", "last.md", result.lastMessage, result.status === "completed");
				result.reportRef = artifact.path;
				if (!options.validation && STRUCTURED) result.structured = parseAgentReport(result.lastMessage);
			}
			if (options.validation) readFinalMessage(result, join(runDir, "last.md"), options.validation);
			if (result.threadId) {
				const registry = loadThreads();
				const previous = registry[label];
				registry[label] = {
					threadId: result.threadId,
					cwd,
					sandbox: options.sandboxLabel,
					lastActiveAt: Date.now(),
					runs: (previous?.threadId === result.threadId ? previous.runs : 0) + 1,
				};
				saveThreads(registry);
			}
		} catch (error) {
			result.status = result.status === "completed" ? "failed" : result.status;
			result.error = `落盘失败：${error instanceof Error ? error.message : String(error)}`;
		}
	};

	// Shared leases retain the child PID until exit, so leased attempts still own their process.
	// 共享租约要求"子进程退出后才释放槽位"，而池化会让进程常驻 → 两者不能同时用。
	// 所以开了跨进程锁就退回逐次启停（这是租约的契约，不是退化）。
	const pool = options.lease ? undefined : options.appServerPool;
	let poolKey: string | undefined;
	let appServerStartup: ReturnType<typeof startAppServer> | undefined;
	const boardId = `protocol:${result.id}`;
	let toolCount = 0;
	let lastPushAt = 0;
	/**
	 * app-server 没有 exec 那样的 progress 回调，只有事件流。
	 * 不把增量节流推到看板，面板就会停在「启动 0s」——用户以为卡死（实测反馈）。
	 */
	const pushProgress = (text: string, force = false) => {
		const now = Date.now();
		if (!force && now - lastPushAt < 1000) return;
		lastPushAt = now;
		options.board?.boardAction(boardId, text, toolCount);
	};
	const consume = async () => {
		const sdkSpec: SdkRunSpec = {
			prompt: options.prompt,
			cwd,
			sandbox: options.sandbox,
			signal: stop.signal,
			model: options.modelSpec?.model,
			effort: options.modelSpec?.effort,
			contextWindow: options.modelSpec?.contextWindow,
		};
		const openEvents = async () => {
			if (transport === "app-server") {
				const outputSchema: unknown = options.outputSchema ? JSON.parse(readFileSync(options.outputSchema, "utf8")) : undefined;
				const launch = options.appServer ?? appServerLaunch(options, process.env);
				const start = () =>
					startAppServer({
						...launch,
						signal: stop.signal,
						lease: options.lease,
						stderrLog: join(options.runDir, "app-server.stderr.log"),
					});
				poolKey = appServerConnectionKey(launch);
				appServerStartup = pool
					? pool.acquireConnection(poolKey, start, stop.signal).then(({ connection, warm, handshakeMs }) => {
							// Capture this borrow before cleanup releases the connection to another run.
							Object.assign(result, { warm, handshakeMs });
							return connection;
						})
					: start();
				const connection = await appServerStartup.catch((error) => {
					// Once a turn may have started, exec fallback could repeat its side effects.
					initializationFailed = true;
					throw error;
				});
				connection.setSignal(stop.signal);
				appServerConnection = connection;
				if (!pool) close = connection.close;
				stop.signal.throwIfAborted();
				return runAppServerTurn(connection, {
					...sdkSpec,
					resume: options.resume,
					forkFrom: options.forkFrom ?? (options.planOnly ? options.resume : undefined),
					outputSchema,
					settleSteering: options.liveSession?.settle,
					attachSteering(target) {
						stop.signal.throwIfAborted();
						detachSteering = options.liveSession?.attach({
							turnId: target.turnId,
							send: (text, expectedTurnId) => steerTurn(connection, target, expectedTurnId ?? target.turnId, text),
						});
						return () => detachSteering?.();
					},
				});
			}
			if (transport === "sdk-codex") {
				const sdk = await (options.loadCodex ?? loadCodexSdk)();
				stop.signal.throwIfAborted();
				return runCodexSdk(sdk, { ...sdkSpec, resume: options.resume });
			}
			const sdk = await (options.loadQoder ?? loadQoderSdk)();
			stop.signal.throwIfAborted();
			const executable = resolveBin(agent, options.binPath);
			if (!executable || basename(executable) !== "qoderclicn") throw new Error("Qoder SDK requires a qoderclicn executable");
			// 报告形状靠函数调用强制（默认关）：见 reportServerMount 与 ISSUES 2026-12-10。
			const mcpServers = { ...(options.mountedMcp?.servers ?? {}), ...(reportServerMount(options) ?? {}) };
			const session = await runQoderSdk(sdk, sdkSpec, {
				profile: options.profileName ?? agent,
				pathToQoderCLIExecutable: executable,
				...(options.resume ? { resume: options.resume } : {}),
				...(options.forkFrom ? { fork: true } : {}),
				...(options.configDir ? { configDir: options.configDir } : {}),
				// SDK consumes the exact artifact selected for the exec fallback of this attempt.
				...(Object.keys(mcpServers).length ? { mcpServers } : {}),
				...(options.envExtra ? { envExtra: options.envExtra } : {}),
				...(options.modelSpec?.effort ? { effort: options.modelSpec.effort } : {}),
				...(options.modelSpec?.contextWindow ? { contextWindow: options.modelSpec.contextWindow } : {}),
				...(options.maxTools ? { maxTurns: options.maxTools } : {}),
				...(options.sandbox === "read" ? { readOnly: true } : {}),
			});
			close = session.close;
			cancel = session.cancel;
			// 暖启动证据：qoder 的复用判定来自"命中一个已起好的 daemon"，与 codex app-server 同口径
			result.warm = session.warm;
			if (session.handshakeMs !== undefined) result.handshakeMs = session.handshakeMs;
			// Qoder exposes an input stream. Its acknowledgement means the stream consumed the message.
			if (stop.signal.aborted) await cancelSession();
			else detachSteering = options.liveSession?.attach({ send: session.deliver });
			return session.events;
		};
		let delta = "";
		let confirmPrompt = options.onPromptAccepted;
		for await (const event of await openEvents()) {
			if (stop.signal.aborted) continue;
			writeRunEvent(log, JSON.stringify(event));
			if (
				event.kind === "turn.started" ||
				event.kind === "message.delta" ||
				event.kind === "message.completed" ||
				event.kind === "tool.result" ||
				(event.kind === "turn.finished" && event.status === "done")
			) {
				confirmPrompt?.();
				confirmPrompt = undefined;
			}
			switch (event.kind) {
				case "session.started":
					// 一旦拿到 session，上游就可能已经开始干活：此后再回退 exec = 重复执行副作用
					mayHaveRun = true;
					result.threadId = event.id;
					updateMeta(runDir, { threadId: event.id });
					// 有了 threadId 就更新登记：Pi 退出时才能写出"续跑用哪个 id"
					noteRunResumeId(runDir, event.id);
					break;
				case "message.delta":
					delta += event.text;
					pushProgress(`生成中 ${delta.length} 字`);
					break;
				case "message.completed":
					delta = "";
					result.messages.push(event.text);
					result.lastMessage = event.text;
					break;
				case "tool.result":
					// A tool result shows the turn exceeded the report rewrite’s text-only scope.
					if (options.reportOnly) {
						void cancel?.().catch(() => {});
						throw new Error("报告修复派发调用了工具");
					}
					toolCount += 1;
					result.commands.push(eventToolCommand(event, transport));
					pushProgress(`[tool] ${event.summary ?? "返回"}`, true);
					break;
				case "usage":
					result.usage = {
						input: event.input ?? result.usage.input,
						cached: event.cached ?? result.usage.cached,
						output: event.output ?? result.usage.output,
						reasoning: event.reasoning ?? result.usage.reasoning,
					};
					result.credits = event.costCredits ?? result.credits;
					break;
				case "turn.finished":
					if (delta) {
						result.messages.push(delta);
						result.lastMessage = delta;
					}
					result.status = turnStatuses[event.status];
					result.error = event.status === "done" ? undefined : (event.reason ?? `${transportLabel} turn ${event.status}`);
					return;
			}
		}
		throw new Error(`${transportLabel} event stream ended before turn.finished`);
	};

	// A protocol attempt gets its own row so exec fallback cannot inherit its capability label.
	try {
		options.board?.boardAdd(
			boardId,
			agent,
			label,
			formatAgentTarget(agent, { ...options.modelSpec, profile: options.profileName, configDir: options.configDir }),
			// options.transport 由 runSelectedAttempt 传成 selected.name（实际选中的传输）。
			transport,
		);
		mkdirSync(runDir, { recursive: true });
		writeRunningMeta({ ...options, argv: [transport === "app-server" ? "app-server" : `sdk:${transport}`] }, result.id, false);
		log.eventBytes = statSync(join(runDir, "events.jsonl"), { throwIfNoEntry: false })?.size ?? 0;
		if (signal?.aborted) abort();
		stop.signal.throwIfAborted();
		signal?.addEventListener("abort", abort, { once: true });
		// Drain on user cancellation. Keep the deadline as the escape hatch for a stuck SDK.
		const deadline = new Promise<never>((_resolve, reject) => {
			if (options.timeoutMs <= 0) return;
			timer = setTimeout(() => {
				timedOut = !stop.signal.aborted;
				stop.abort(new Error(`${transportLabel} attempt timed out`));
				reject(stop.signal.reason);
			}, options.timeoutMs);
		});
		await Promise.race([
			deadline,
			consume().finally(async () => {
				await cancellation;
			}),
		]);
		stop.signal.throwIfAborted();
		persistOutcome();
	} catch (error) {
		result.status = timedOut
			? "timeout"
			: stop.signal.aborted
				? "aborted"
				: !initializationFailed && error instanceof AppServerExitError
					? "stalled"
					: "failed";
		const reasonForCancellation = cancellationReason(result.status, signal);
		if (reasonForCancellation !== undefined) result.cancelReason = reasonForCancellation;
		const failure = stop.signal.aborted ? stop.signal.reason : error;
		result.error = failure instanceof Error ? failure.message : String(failure);
		if (!stop.signal.aborted) result.bridgeError = `${transport}: ${result.error}`;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", abort);
		stop.signal.removeEventListener("abort", cancelSession);
		detachSteering?.();
		close?.();
		// The attempt deadline can settle during initialization. Keep scheduler
		// release and exec fallback behind child termination even in that race.
		if (appServerStartup) {
			const connection = await appServerStartup.catch(() => undefined);
			if (connection && pool && poolKey !== undefined) {
				connection.setSignal(undefined);
				// turn 结束后主动退订 thread：`thread/unsubscribe` 是**连接级**的，
				// 只要池里这个连接还订阅着，daemon 的 ad-store writer 就不会释放，
				// 下一次 `thread/resume` 必然撞 `already has an active writer`
				// （实测 3 小时内 2 次 failed，都是问答恢复/续跑时撞的）。
				// 连接本身保留（热启动仍在），只把 writer 交还。
				if (result.threadId && !result.bridgeError && !stop.signal.aborted) await releaseThread(connection, result.threadId);
				pool.releaseAfterTurn(poolKey, connection, { keepForResume: !result.bridgeError && !stop.signal.aborted });
			} else {
				connection?.close();
				await connection?.terminated;
			}
		}
		result.durationMs = Date.now() - started;
		options.board?.boardDone(boardId, result.status, result.durationMs);
		updateMeta(runDir, {
			status: result.status,
			threadId: result.threadId,
			exitCode: result.exitCode,
			durationMs: result.durationMs,
			usage: result.usage,
			credits: result.credits,
			commands: result.commands,
			error: result.error,
			...(result.cancelReason === undefined ? {} : { cancelReason: result.cancelReason }),
			finishedAt: new Date().toISOString(),
			truncated: result.truncated,
		});
	}
	// 单独记录目录回退，因为请求的模型名可能未被服务端接受。
	if (appServerConnection) result.modelCatalog = appServerConnection.sawFallbackMetadata() ? "fallback" : "ok";
	noteRunEnded(runDir);
	return { result, transport, mayHaveRun, ...(initializationFailed ? { initializationFailed } : {}) };
}
