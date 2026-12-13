import { mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { DelegationPreflightOptions } from "../../core/brief-lint.js";
import { formatAgentTarget, resolveBin } from "../../core/agents-config.js";
import type { PreparedQoderMcp } from "../../core/mount.js";
import { STRUCTURED } from "../../core/config.js";
import { createAttemptWatch, type AttemptWatch } from "./attempt-watch.js";
import { qoderAttemptOptions } from "../../bridge/sdk-qoder.js";
import type { Board, RunResult, SpawnArgs, TaskSpec } from "../../core/types.js";
import { cancellationReason } from "../../bridge/termination.js";
import { writeRunEvent } from "../../bridge/event-log.js";
import { updateIdentity } from "../../core/run-identity.js";
import { beatEnded, refreshRunHeartbeat, type RunPhase } from "../../store/heartbeat.js";
import { noteRunEnded, noteRunResumeId, noteRunStarted } from "../../core/active-runs.js";
import { loadQoderSdk, runQoderSdk } from "../../bridge/sdk-qoder.js";
import { AppServerExitError, releaseThread, runAppServerTurn, startAppServer, steerTurn } from "../../bridge/app-server.js";
import { appServerConnectionKey, type AppServerPool } from "../../bridge/app-server-pool.js";
import { eventToolCommand } from "../../bridge/state-machine.js";
import {
	appServerLaunch,
	selectTransport,
	type Sandbox,
	type SdkRunSpec,
	type TransportName,
	type TransportOptions,
} from "../../bridge/transport.js";
import { approvalCollectorFor } from "../../bridge/approval-wiring.js";
import { loadThreads, saveThreads, writeReportArtifact } from "../../store/runs.js";
import { parseAgentReport } from "../../core/report.js";
import { skipResult } from "../report.js";
import { appendRetryDetail } from "../../store/logs.js";
import { readFinalMessage } from "../validation.js";
import type { LiveSession } from "../../bridge/live-sessions.js";
import { readSubmittedReport } from "../../core/report-tool.js";
import { localThreadHolder } from "../thread-holder.js";
import { failureFeedback } from "../scheduler.js";

type SdkLoaders = Pick<TransportOptions, "loadQoder">;
const turnStatuses = { done: "completed", failed: "failed", blocked: "skipped" } as const;
type AttemptContext = {
	spec: TaskSpec & DelegationPreflightOptions;
	resume?: string;
	forkFrom?: string;
	liveSession?: LiveSession;
	appServerPool?: AppServerPool;
	board?: Board;
	onPromptAccepted?: () => void;
	/** 仅在 completed 且报告仍缺失时保留 thread writer。 */
	holdThread?: boolean;
};
type MountedAttempt = SpawnArgs & { mountedMcp?: PreparedQoderMcp };
type SdkAttemptOptions = MountedAttempt &
	AttemptContext &
	SdkLoaders & {
		transport: TransportName;
		sandbox: Sandbox;
		appServer?: TransportOptions["appServer"];
	};
export async function runSelectedAttempt(
	spawn: MountedAttempt,
	context: AttemptContext,
	options: Omit<TransportOptions, "agent"> = {},
): Promise<RunResult> {
	const env = options.env ?? process.env;
	const transport = context.spec.transport ?? options.transport;
	let qoder: ReturnType<typeof loadQoderSdk> | undefined;
	const loadQoder = () => (qoder ??= (options.loadQoder ?? loadQoderSdk)());
	// Reuse the launch that passed the probe because the mounted home selects the account.
	const appServer = spawn.agent === "codex" ? (options.appServer ?? appServerLaunch(spawn, env)) : undefined;
	let selected;
	try {
		selected = await selectTransport({
			...options,
			agent: spawn.agent,
			env: { ...env, ...spawn.envExtra },
			transport,
			loadQoder,
			appServer,
			sharedLeases: spawn.lease ? true : options.sharedLeases,
		});
	} catch (error) {
		return skipResult(spawn.label, error instanceof Error ? error.message : String(error));
	}
	const sandbox =
		spawn.planOnly || spawn.sandboxLabel === "read-only" ? "read" : spawn.sandboxLabel === "danger-full-access" ? "full" : "workspace";
	const { skills, mcp, requiredFlags } = context.spec;
	const unsupported = [...(skills?.length ? ["skills 注入"] : []), ...(mcp?.length ? ["MCP 注入"] : []), ...(requiredFlags ?? [])];
	if (unsupported.length)
		return skipResult(spawn.label, `${selected.name} 不支持派发要求 ${unsupported.join("、")}，请移除这些 CLI 专属要求后重试。`);

	const { result } = await runSdkAttempt({
		...spawn,
		...context,
		sandbox,
		transport: selected.name,
		loadQoder,
		appServer,
	});
	// scheduler 的重试闸门在通用 post-process 之前执行，必须先分类原始传输错误。
	if (result.status === "failed" || result.status === "stalled") result.feedback = failureFeedback(result.error);
	return result;
}

export async function runSdkAttempt(options: SdkAttemptOptions): Promise<{ result: RunResult; transport: TransportName }> {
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
		profile: options.profileName,
		startedAt: Date.now(),
	});
	const stop = new AbortController();
	const abort = () => stop.abort(signal?.reason);
	let cancellation: Promise<void> | undefined;
	let cancel: (() => Promise<void>) | undefined;
	let close: (() => void) | undefined;
	let detachSteering: (() => void) | undefined;
	let timedOut = false;
	let initializationFailed = false;
	/**
	 * 取消的**归因留痕**（I-082）。
	 *
	 * 为什么必须记：现场 `mxlmrzvl`（147s 整轮报废，`aborted_streaming: Operation aborted`）查到最后
	 * 只知道"CLI 收到了一条 interrupt"，无法回答**是谁发的**——我们自己的 abort 路径与"别的进程/CLI 自己"
	 * 只有靠 `stop.signal.aborted` 区分，而那个状态在进程退出后就没了。记一行，事后能直接读。
	 */
	const noteCancel = (why: string) => {
		try {
			appendRetryDetail(
				runDir,
				0,
				`cancel: ${why} · signalAborted=${stop.signal.aborted} · session=${(options.resume ?? "new").slice(0, 12)}`,
			);
		} catch {
			/* 归因写不进去不该影响取消本身 */
		}
	};
	const cancelSession = () => {
		noteCancel("abort-listener");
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
	 * 产物落盘失败不能标 bridgeError：传输已执行时回退 exec 会重复副作用。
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
	/**
	 * 看板行的键必须是 runId 本身，不能加 `protocol:` 之类前缀。
	 * 实测（2026-12-13，用户报"明明只派了一个，面板却两行"）：桥的 `started` 事件按 runId 登记一行，
	 * 这里再按 `protocol:<runId>` 登记一行，于是同一个 run 两行；而 `boardAction` 只认带前缀的那行，
	 * 另一行永远停在「启动」。前缀是 a5123dc 引入的，但 runId 本身就是 attempt 唯一的，前缀没有区分作用。
	 */
	const boardId = result.id;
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
				const appServerDecisions = approvalCollectorFor("app-server");
				if (appServerDecisions) result.approvalDecisions = appServerDecisions;
				const start = () =>
					startAppServer({
						...launch,
						signal: stop.signal,
						lease: options.lease,
						stderrLog: join(options.runDir, "app-server.stderr.log"),
						approvalDecisions: appServerDecisions,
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
					holdThread: options.holdThread,
					hasThreadHolder: (threadId) => localThreadHolder(threadId) !== undefined,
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
			const sdk = await (options.loadQoder ?? loadQoderSdk)();
			stop.signal.throwIfAborted();
			const executable = resolveBin(agent, options.binPath);
			if (!executable || basename(executable) !== "qoderclicn")
				throw new Error(
					[
						"qoder 传输需要 qoderclicn 可执行文件：",
						executable ? `当前解析到 ${executable}（文件名不是 qoderclicn）` : "PATH 里没有找到 qoderclicn",
						"修复：/agent bin qoder <qoderclicn 的绝对路径>（例如 `which qoderclicn` 的输出），",
						'或改派 `agent: "codex"`（走 app-server）。',
					].join(" "),
				);
			// 参数映射（含报告通道挂载）在 sdk-qoder 里，这里只拿结果。
			const qoderOptions = qoderAttemptOptions(options, agent, executable);
			// 把 CLI 的 stderr 接进 run 的进度日志：MCP server 启动失败只在这里留痕，
			// 不接住的话"配置里有、会话里没有"永远无法定位（实测为此多跑了两轮）。
			const stderrSink = (data: string) => {
				const line = data.trim();
				if (line)
					writeRunEvent(
						{ a: { runDir: options.runDir }, result: {}, eventBytes: 0, eventSegments: 0 },
						JSON.stringify({ kind: "cli.stderr", text: line.slice(0, 400) }),
					);
			};
			const session = await runQoderSdk(sdk, sdkSpec, { ...qoderOptions, stderr: stderrSink });
			close = session.close;
			cancel = session.cancel;
			// 暖启动证据：qoder 的复用判定来自"命中一个已起好的 daemon"，与 codex app-server 同口径
			result.warm = session.warm;
			if (session.handshakeMs !== undefined) result.handshakeMs = session.handshakeMs;
			if ("approvalDecisions" in session) result.approvalDecisions = session.approvalDecisions;
			// Qoder exposes an input stream. Its acknowledgement means the stream consumed the message.
			if (stop.signal.aborted) await cancelSession();
			else detachSteering = options.liveSession?.attach({ send: session.deliver });
			return session.events;
		};
		let delta = "";
		let currentPhase: RunPhase = "spawn";
		let confirmPrompt = options.onPromptAccepted;
		for await (const event of await openEvents()) {
			if (stop.signal.aborted) continue;
			// 心跳必须跟着每个事件走：SDK 路径（qoder / codex-sdk）此前**从不刷新心跳**，
			// 于是 run 目录里没有 heartbeat.json，判活与"卡住"判定全部失效（实测）。
			currentPhase = refreshRunHeartbeat(runDir, currentPhase, JSON.stringify(event));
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
					result.threadId = event.id;
					// 身份文件是唯一在派发期就存在的载体：run 被 kill/上限打断时没有回执，
					// `/codex resume` 只能从这里拿到会话 id（meta 已在 C2 退役）。
					updateIdentity(runDir, { threadId: event.id, ...(options.configDir ? { configDir: options.configDir } : {}) });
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
					if (event.status === "done") result.exitCode = 0;
					result.error = event.status === "done" ? undefined : (event.reason ?? `${transportLabel} turn ${event.status}`);
					return;
			}
		}
		throw new Error(`${transportLabel} event stream ended before turn.finished`);
	};

	// 在 try 之前声明：finally 要能清理定时器（声明在 try 里就出了作用域）
	let watch: AttemptWatch | undefined;
	// A protocol attempt owns a separate capability-labelled board row.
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
		// 不再写 meta.json 的 running 快照：派发期的身份由 fenceRun 写入的 attempt.json 承担
		// （它才是判活与 fencing 的真源）。
		log.eventBytes = statSync(join(runDir, "events.jsonl"), { throwIfNoEntry: false })?.size ?? 0;
		if (signal?.aborted) abort();
		stop.signal.throwIfAborted();
		signal?.addEventListener("abort", abort, { once: true });
		// Drain on user cancellation. Keep the deadline as the escape hatch for a stuck SDK.
		watch = createAttemptWatch({
			ceilingMs: options.timeoutMs,
			startedAt: Date.now(),
			label: transportLabel,
			onExpire: (message) => {
				timedOut = !stop.signal.aborted;
				stop.abort(new Error(message));
			},
		});
		await Promise.race([
			watch.promise,
			consume().finally(async () => {
				await cancellation;
				beatEnded(runDir); // 收工相位（成功/失败/取消都要落，否则 /codex log 看着像还在跑）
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
		// `aborted_streaming` 是"CLI 收到 interrupt 后把流掐了"的文案：这一行直接回答
		// "当时是不是我们自己在取消"——这是 I-082 唯一能自动区分两个来源的证据。
		if (/aborted_streaming|Operation aborted/i.test(result.error ?? ""))
			appendRetryDetail(runDir, 0, `stream aborted: signalAborted=${stop.signal.aborted} cancelRequested=${Boolean(cancellation)}`);
		const reasonForCancellation = cancellationReason(result.status, signal);
		if (reasonForCancellation !== undefined) result.cancelReason = reasonForCancellation;
		const failure = stop.signal.aborted ? stop.signal.reason : error;
		result.error = failure instanceof Error ? failure.message : String(failure);
		if (!stop.signal.aborted) result.bridgeError = `${transport}: ${result.error}`;
	} finally {
		watch?.dispose();
		signal?.removeEventListener("abort", abort);
		stop.signal.removeEventListener("abort", cancelSession);
		// 上限到时（timeout）没有 abort，所以 `cancelSession` 从来没被调用过——只关输入队列
		// （`close()`）不会让 daemon 释放那条会话，下一轮 resume 会直接撞
		// `session … is already open (state=open)` 并在 10ms 内整轮报废（实测 2026-12-13：
		// 一次跑了 780s 的任务，交付物都在，重试却 0s 失败）。
		if (result.status === "timeout" && cancel && !cancellation) {
			noteCancel("timeout-cleanup");
			// 卡死的 daemon 可能让 interrupt 永不返回：等 5s 就继续，本轮至少要把结果交出去，
			// 泄漏的会话由下一次 already-open 兜底（retry 会丢 resume 换新会话）。
			await Promise.race([cancelSession(), new Promise((resolve) => setTimeout(resolve, 5_000).unref?.())]);
		}
		detachSteering?.();
		close?.();
		// The attempt deadline can settle during initialization. Keep scheduler
		// release and exec fallback behind child termination even in that race.
		if (appServerStartup) {
			const connection = await appServerStartup.catch(() => undefined);
			if (connection && pool && poolKey !== undefined) {
				connection.setSignal(undefined);
				const reusable = !result.bridgeError && !stop.signal.aborted;
				// 报告可能在 turn 内落盘，必须到 finally 再判：此时已交报告就是终态，不能泄漏 writer。
				const holdThread = options.holdThread === true && reusable && result.status === "completed" && !readSubmittedReport(runDir);
				if (result.threadId && reusable) await releaseThread(connection, result.threadId, holdThread);
				pool.releaseAfterTurn(poolKey, connection, { keepForResume: reusable });
			} else {
				connection?.close();
				await connection?.terminated;
			}
		}
		result.durationMs = Date.now() - started;
		options.board?.boardDone(boardId, result.status, result.durationMs);
		// 终态不再落盘到 run 目录：状态/用量/命令都在 RunResult → finalize 写回执，
		// 日志 settled 写入单独的展示字段。原先这一大块 meta 写入是第二个真相（C2 删除）。
	}
	// 单独记录目录回退，因为请求的模型名可能未被服务端接受。
	if (appServerConnection) result.modelCatalog = appServerConnection.sawFallbackMetadata() ? "fallback" : "ok";
	noteRunEnded(runDir);
	return { result, transport };
}
