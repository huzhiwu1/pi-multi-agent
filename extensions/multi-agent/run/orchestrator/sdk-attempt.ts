import { mkdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { DelegationPreflightOptions } from "../../core/brief-lint.js";
import { resolveBin } from "../../core/agents-config.js";
import { STRUCTURED } from "../../core/config.js";
import type { RunResult, SpawnArgs, TaskSpec } from "../../core/types.js";
import { writeRunEvent } from "../../bridge/event-log.js";
import { loadCodexSdk, runCodexSdk } from "../../bridge/sdk-codex.js";
import { loadQoderSdk, runQoderSdk } from "../../bridge/sdk-qoder.js";
import { selectTransport, type Sandbox, type SdkRunSpec, type TransportOptions } from "../../bridge/transport.js";
import { loadThreads, saveThreads, updateMeta, writeReportArtifact, writeRunningMeta } from "../../store/runs.js";
import { parseAgentReport, skipResult } from "../../ui/report.js";
import { readFinalMessage } from "../validation.js";

type SdkTransport = "sdk-codex" | "sdk-qoder";
type SdkLoaders = Pick<TransportOptions, "loadCodex" | "loadQoder">;
type AttemptContext = { spec: TaskSpec & DelegationPreflightOptions; resume?: string; forkFrom?: string };
type SdkAttemptOptions = SpawnArgs & AttemptContext & SdkLoaders & {
	transport: SdkTransport;
	sandbox: Sandbox;
};

const turnStatuses = { done: "completed", failed: "failed", blocked: "skipped" } as const;

function fallbackReason(spawn: SpawnArgs, context: AttemptContext, sandbox: Sandbox, env: NodeJS.ProcessEnv): string | undefined {
	// 只保留「SDK 真的没有等价字段」的回退；其余一律走适配器映射（见 SPEC-014 能力表）。
	if (context.spec.answer) return "SDK transport cannot resume an interactive answer";
	if (spawn.agent === "codex") {
		// codex-sdk 只有 startThread/resumeThread，没有 fork；也没工具调用上限。
		if (context.forkFrom || (spawn.planOnly && context.resume)) return "codex-sdk has no fork (app-server only)";
		if (spawn.binPath || env.PI_CODEX_BIN) return "codex-sdk cannot use a custom CLI binary";
		if (context.spec.maxTools) return "codex-sdk has no tool-call limit (exec only)";
		return undefined;
	}
	// qoder：resume / forkSession / env / settings / extraArgs / allowedTools / maxTurns 都有对应字段，
	// 只有「必须用 qoderclicn 二进制」是适配器自身约束。
	if (sandbox === "read" && !spawn.reportOnly && !spawn.planOnly) return undefined;
	return undefined;
}

export async function runSelectedAttempt(
	spawn: SpawnArgs,
	context: AttemptContext,
	runCodex: (spawn: SpawnArgs) => Promise<RunResult>,
	options: Omit<TransportOptions, "agent"> = {},
): Promise<RunResult> {
	const env = options.env ?? process.env;
	const transport = context.spec.transport ?? options.transport;
	const exec = async (reason?: string) => {
		if (transport === "app-server") return skipResult(spawn.label, "当前派发入口不支持 app-server，请调整派发要求");
		const result = await runCodex(spawn);
		return reason === undefined ? result : { ...result, transport: "exec" as const, transportFallback: reason };
	};
	if (env.PI_MULTI_AGENT_SDK !== "1" && !transport) return exec();

	let codex: ReturnType<typeof loadCodexSdk> | undefined;
	let qoder: ReturnType<typeof loadQoderSdk> | undefined;
	const loadCodex = () => codex ??= (options.loadCodex ?? loadCodexSdk)({
		...(spawn.configDir || spawn.envExtra ? {
			env: {
				...Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
				...spawn.envExtra,
				...(spawn.configDir ? { CODEX_HOME: spawn.configDir } : {}),
			},
		} : {}),
	});
	const loadQoder = () => qoder ??= (options.loadQoder ?? loadQoderSdk)();
	const selected = await selectTransport({ agent: spawn.agent, env, transport, loadCodex, loadQoder });
	if (selected.name !== "sdk-codex" && selected.name !== "sdk-qoder") return exec(selected.reason);
	const sandbox = spawn.reportOnly || spawn.planOnly || spawn.sandboxLabel === "read-only"
		? "read" : spawn.sandboxLabel === "danger-full-access" ? "full" : "workspace";
	const reason = fallbackReason(spawn, context, sandbox, env);
	if (reason) return exec(reason);
	const { skills, mcp, requiredFlags } = context.spec;
	const unsupported = [
		...(skills?.length ? ["skills 注入"] : []),
		...(mcp?.length ? ["MCP 注入"] : []),
		...(requiredFlags ?? []),
	];
	if (unsupported.length) {
		return skipResult(spawn.label, `${selected.name} 不支持派发要求 ${unsupported.join("、")}，请调整要求或显式选择 exec。`);
	}

	const { result } = await runSdkAttempt({ ...spawn, ...context, sandbox, transport: selected.name, loadCodex, loadQoder });
	if (result.status === "failed" && result.bridgeError && !spawn.reportOnly && !spawn.signal?.aborted) return exec(result.bridgeError);
	return result;
}

export async function runSdkAttempt(options: SdkAttemptOptions): Promise<{ result: RunResult; transport: SdkTransport }> {
	const { agent, cwd, runDir, label, signal, transport } = options;
	const started = Date.now();
	const result: RunResult = {
		id: basename(runDir), name: label, agent, transport, runDir,
		status: "failed", exitCode: null, durationMs: 0, truncated: false,
		usage: { input: 0, cached: 0, output: 0, reasoning: 0 },
		commands: [], messages: [], lastMessage: "",
	};
	const log = { a: { runDir }, result, eventBytes: 0, eventSegments: 0 };
	const stop = new AbortController();
	const abort = () => stop.abort(signal?.reason);
	let timer: ReturnType<typeof setTimeout> | undefined;
	let removeStopListener: (() => void) | undefined;
	let cancel: (() => Promise<void>) | undefined;
	let close: (() => void) | undefined;
	let timedOut = false;

	const consume = async () => {
		const sdkSpec: SdkRunSpec = {
			prompt: options.prompt, cwd, sandbox: options.sandbox, signal: stop.signal,
			model: options.modelSpec?.model, effort: options.modelSpec?.effort,
		};
		const openEvents = async () => {
			if (transport === "sdk-codex") {
				const sdk = await (options.loadCodex ?? loadCodexSdk)();
				stop.signal.throwIfAborted();
				return runCodexSdk(sdk, { ...sdkSpec, resume: options.resume });
			}
			const sdk = await (options.loadQoder ?? loadQoderSdk)();
			stop.signal.throwIfAborted();
			const executable = resolveBin(agent, options.binPath);
			if (!executable || basename(executable) !== "qoderclicn") throw new Error("Qoder SDK requires a qoderclicn executable");
			const session = await runQoderSdk(sdk, sdkSpec, {
				profile: options.profileName ?? agent,
				pathToQoderCLIExecutable: executable,
				...(options.resume ? { resume: options.resume } : {}),
				...(options.forkFrom ? { fork: true } : {}),
				...(options.configDir ? { configDir: options.configDir } : {}),
				...(options.envExtra ? { envExtra: options.envExtra } : {}),
				...(options.modelSpec?.effort ? { effort: options.modelSpec.effort } : {}),
				...(options.maxTools ? { maxTurns: options.maxTools } : {}),
				...(options.sandbox === "read" ? { readOnly: true } : {}),
			});
			close = session.close;
			cancel = session.cancel;
			if (stop.signal.aborted) {
				close();
				void cancel().catch(() => {});
				stop.signal.throwIfAborted();
			}
			return session.events;
		};
		let delta = "";
		for await (const event of await openEvents()) {
			stop.signal.throwIfAborted();
			writeRunEvent(log, JSON.stringify(event));
			switch (event.kind) {
				case "session.started":
					result.threadId = event.id;
					updateMeta(runDir, { threadId: event.id });
					break;
				case "message.delta":
					delta += event.text;
					break;
				case "message.completed":
					delta = "";
					result.messages.push(event.text);
					result.lastMessage = event.text;
					break;
				case "tool.result":
					if (options.reportOnly) {
						void cancel?.().catch(() => {});
						throw new Error("报告修复派发调用了工具");
					}
					result.commands.push({ command: `sdk:${event.id}`, exitCode: event.ok ? 0 : 1 });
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
					result.error = event.status === "done" ? undefined : event.reason ?? `SDK turn ${event.status}`;
					return;
			}
		}
		throw new Error("SDK event stream ended before turn.finished");
	};

	try {
		mkdirSync(runDir, { recursive: true });
		writeRunningMeta({ ...options, argv: [`sdk:${transport}`] }, result.id, false);
		log.eventBytes = statSync(join(runDir, "events.jsonl"), { throwIfNoEntry: false })?.size ?? 0;
		if (signal?.aborted) abort();
		stop.signal.throwIfAborted();
		signal?.addEventListener("abort", abort, { once: true });
		if (options.timeoutMs > 0) timer = setTimeout(() => {
			timedOut = true;
			stop.abort(new Error("SDK attempt timed out"));
		}, options.timeoutMs);
		const interrupted = new Promise<never>((_resolve, reject) => {
			const onStop = () => reject(stop.signal.reason);
			stop.signal.addEventListener("abort", onStop, { once: true });
			removeStopListener = () => stop.signal.removeEventListener("abort", onStop);
		});
		await Promise.race([interrupted, consume()]);
		stop.signal.throwIfAborted();
		if (result.lastMessage) {
			const artifact = writeReportArtifact(runDir, "raw-response", "last.md", result.lastMessage, result.status === "completed");
			result.reportRef = artifact.path;
			if (!options.validation && STRUCTURED) result.structured = parseAgentReport(result.lastMessage);
		}
		if (options.validation) readFinalMessage(result, join(runDir, "last.md"), options.validation);
		if (result.threadId) {
			const registry = loadThreads();
			const previous = registry[label];
			registry[label] = { threadId: result.threadId, cwd, sandbox: options.sandboxLabel, lastActiveAt: Date.now(),
				runs: (previous?.threadId === result.threadId ? previous.runs : 0) + 1 };
			saveThreads(registry);
		}
	} catch (error) {
		result.status = timedOut ? "timeout" : stop.signal.aborted ? "aborted" : "failed";
		const failure = stop.signal.aborted ? stop.signal.reason : error;
		result.error = failure instanceof Error ? failure.message : String(failure);
		if (!stop.signal.aborted) result.bridgeError = `${transport}: ${result.error}`;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", abort);
		removeStopListener?.();
		close?.();
		if (stop.signal.aborted && cancel) void cancel().catch(() => {});
		result.durationMs = Date.now() - started;
		updateMeta(runDir, {
			status: result.status, threadId: result.threadId, exitCode: result.exitCode, durationMs: result.durationMs,
			usage: result.usage, credits: result.credits, commands: result.commands, error: result.error,
			finishedAt: new Date().toISOString(), truncated: result.truncated,
		});
	}
	return { result, transport };
}
