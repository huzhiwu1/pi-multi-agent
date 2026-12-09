import { readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { resolveBin } from "../core/agents-config.js";
import { runAppServerTurn, startAppServer } from "./app-server.js";
import type { AgentName, RunResult, SpawnArgs } from "../core/types.js";
import { cancellationReason } from "./termination.js";
import { createRunner } from "./runner.js";
import { loadCodexSdk, runCodexSdk } from "./sdk-codex.js";
import { loadQoderSdk, runQoderSdk, type QoderRunOptions } from "./sdk-qoder.js";

export type TransportName = "exec" | "sdk-codex" | "sdk-qoder" | "app-server";
export type Sandbox = "read" | "workspace" | "full";
export type AgentEvent =
	| { kind: "session.started"; id: string }
	| { kind: "turn.started"; turn: number }
	| { kind: "message.delta"; text: string }
	| { kind: "message.completed"; text: string }
	| { kind: "tool.result"; id: string; ok: boolean; summary?: string }
	| { kind: "usage"; input?: number; cached?: number; output?: number; reasoning?: number; costCredits?: number }
	| { kind: "turn.finished"; status: "done" | "failed" | "blocked"; reason?: string }
	| { kind: "unknown"; rawType: string; sample: string };

export interface SdkRunSpec {
	prompt: string;
	cwd: string;
	sandbox: Sandbox;
	model?: string;
	/** 思考强度（codex: modelReasoningEffort；qoder: 由 SDK/CLI 自身配置） */
	effort?: string;
	signal?: AbortSignal;
}

export interface Transport {
	name: TransportName;
	available(): Promise<boolean>;
	run(spec: SdkRunSpec): AsyncIterable<AgentEvent>;
}

export interface TransportSelection {
	name: TransportName;
	reason?: string;
}

type AppServerLaunch = { bin: string; cwd: string; env?: NodeJS.ProcessEnv };

export interface TransportOptions {
	agent: AgentName;
	env?: NodeJS.ProcessEnv;
	/** profile 里可以用人话 "sdk"（按 agent 归一成 sdk-codex / sdk-qoder） */
	transport?: TransportName | "sdk";
	appServer?: AppServerLaunch;
	loadCodex?: typeof loadCodexSdk;
	loadQoder?: typeof loadQoderSdk;
}

// `--help` 探测按二进制路径缓存：一次派发链里可能被问多次（预检、重试、报告修复），
// 每次都串行 spawn 一个进程等于给每次派发加 5s 上限的额外等待；真实可用性仍由 initialize 握手决定。
const appServerProbe = new Map<string, Promise<boolean>>();

async function appServerAvailable(launch: AppServerLaunch): Promise<boolean> {
	const key = `${launch.bin}\u0000${launch.cwd}`;
	const cached = appServerProbe.get(key);
	if (cached) return cached;
	const probe = probeAppServer(launch);
	appServerProbe.set(key, probe);
	// 失败不缓存，避免一次环境抖动（比如 PATH 还没就绪）永久判死
	probe.then((ok) => { if (!ok) appServerProbe.delete(key); }).catch(() => appServerProbe.delete(key));
	return probe;
}

async function probeAppServer(launch: AppServerLaunch): Promise<boolean> {
	return new Promise((resolve) => {
		execFile(
			launch.bin,
			["app-server", "--help"],
			{
				cwd: launch.cwd,
				env: launch.env,
				timeout: 5_000,
				killSignal: "SIGKILL",
			},
			(error) => resolve(!error),
		);
	});
}

async function resolveTransport(options: TransportOptions) {
	const { agent, env = process.env } = options;
	const flag = env.PI_MULTI_AGENT_SDK;
	// profile 里写的是人话（"sdk"/"exec"），而传输名是按 agent 分的（sdk-codex / sdk-qoder）。
	// 这里做一次归一：否则 profile 写 "sdk" 会被当成"这个传输跑不了该 agent"而静默退回 exec。
	const sdkName = agent === "codex" ? "sdk-codex" : "sdk-qoder";
	const transport = options.transport === "sdk" ? sdkName : options.transport;
	// The SDK toggle controls SDK loading. app-server has its own explicit opt-in.
	if (transport === "app-server") {
		if (agent !== "codex") return { selection: { name: "exec", reason: `app-server cannot run ${agent}` } as const };
		const launch = options.appServer ?? { bin: resolveBin(agent) ?? "codex", cwd: process.cwd(), env };
		if (await appServerAvailable(launch)) return { selection: { name: "app-server" } as const, appServer: launch };
		return { selection: { name: "exec", reason: "Codex app-server --help failed" } as const };
	}
	// Keep the CLI path independent of SDK loading until a caller opts in.
	if (flag === "0" || transport === "exec" || (flag !== "1" && !transport)) {
		return { selection: { name: "exec" } as const };
	}
	if (transport && transport !== sdkName) {
		return { selection: { name: "exec", reason: `${transport} cannot run ${agent}` } as const };
	}
	try {
		if (agent === "codex") {
			const sdk = await (options.loadCodex ?? loadCodexSdk)();
			return { selection: { name: "sdk-codex" } as const, codex: sdk };
		}
		const sdk = await (options.loadQoder ?? loadQoderSdk)();
		return { selection: { name: "sdk-qoder" } as const, qoder: sdk };
	} catch (error) {
		// Keep the load failure visible so callers can distinguish fallback from deliberate exec selection.
		const detail = error instanceof Error ? error.message : String(error);
		return { selection: { name: "exec", reason: `${sdkName} unavailable: ${detail}` } as const };
	}
}

export function appServerLaunch(spawn: SpawnArgs, env: NodeJS.ProcessEnv): AppServerLaunch {
	return {
		bin: resolveBin(spawn.agent, spawn.binPath) ?? "codex",
		cwd: spawn.cwd,
		// The mounted home must win over profile env to keep credentials and config isolated.
		env: { ...env, ...spawn.envExtra, ...(spawn.configDir ? { CODEX_HOME: spawn.configDir } : {}) },
	};
}

export async function selectTransport(options: TransportOptions): Promise<TransportSelection> {
	return (await resolveTransport(options)).selection;
}

/** Explicit entry point for callers that consume either a legacy result or SDK events. */
export async function runTransport(
	options: Omit<TransportOptions, "agent">,
	runner: ReturnType<typeof createRunner>,
	spawn: SpawnArgs,
	spec: SdkRunSpec & { resume?: string; qoder?: QoderRunOptions },
) {
	const resolved = await resolveTransport({
		...options,
		agent: spawn.agent,
		appServer:
			options.appServer ??
			(options.transport === "app-server" && spawn.agent === "codex"
				? appServerLaunch(spawn, options.env ?? process.env)
				: undefined),
	});
	if (resolved.appServer) {
		const outputSchema: unknown = spawn.outputSchema ? JSON.parse(readFileSync(spawn.outputSchema, "utf8")) : undefined;
		const deadline = spawn.timeoutMs > 0 ? AbortSignal.timeout(spawn.timeoutMs) : undefined;
		const signal = deadline && spec.signal ? AbortSignal.any([deadline, spec.signal]) : (deadline ?? spec.signal);
		try {
			const connection = await startAppServer({ ...resolved.appServer, signal });
			return {
				selection: resolved.selection,
				events: runAppServerTurn(connection, { ...spec, outputSchema, forkFrom: spawn.planOnly ? spec.resume : undefined }),
			};
		} catch (error) {
			signal?.throwIfAborted();
			return runExec(runner, spawn, `app-server initialization failed: ${String(error)}`);
		}
	}
	if (resolved.codex) {
		return { selection: resolved.selection, events: runCodexSdk(resolved.codex, spec) };
	}
	if (resolved.qoder && spec.qoder) {
		let initError: unknown;
		const session = await runQoderSdk(resolved.qoder, spec, spec.qoder).catch((error) => {
			initError = error;
			return undefined;
		});
		if (session) return { selection: resolved.selection, ...session };
		// 回退原因要带上真实异常：只写"initialized failed"会让"daemon 起不来"和"凭据过期"看起来一样。
		const detail = initError instanceof Error ? initError.message : String(initError);
		return runExec(runner, spawn, `sdk-qoder failed to initialize: ${detail}`);
	}
	return runExec(runner, spawn, resolved.qoder ? "sdk-qoder requires a profile and CN CLI path" : resolved.selection.reason);
}

async function runExec(
	runner: ReturnType<typeof createRunner>,
	spawn: SpawnArgs,
	reason?: string,
): Promise<{ selection: TransportSelection; result: RunResult }> {
	const result = await runner.runCodex(spawn);
	const reasonForCancellation = cancellationReason(result.status, spawn.signal);
	// Prefer the runner’s diagnosis when it has already recorded the cancellation reason.
	if (reasonForCancellation !== undefined) result.cancelReason ??= reasonForCancellation;
	return { selection: { name: "exec", ...(reason === undefined ? {} : { reason }) }, result };
}
