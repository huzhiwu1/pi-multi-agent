import { readFileSync, statSync } from "node:fs";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadAgentsConfig, resolveBin } from "../core/agents-config.js";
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
	/** 思考块到达（**不带正文**）：只用于刷新心跳相位，避免长思考被判卡住。 */
	| { kind: "thinking.delta" }
	/** 工具调用开始；summary 只放路径/命令这类定位信息，不放 input 全文（会带出密钥与文件正文）。 */
	| { kind: "tool.call"; id: string; name: string; summary?: string }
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
	/** 上下文窗口（qoder 专用；codex 写在 config.toml 里） */
	contextWindow?: number;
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
	/** 跨进程租约目前只能约束每次派发单独启动的 Qoder 进程。 */
	sharedLeases?: boolean;
	/** 只有 exec 能传递额外写目录，故在探测任何协议之前处理。 */
	extraWriteRoots?: readonly string[];
	loadCodex?: typeof loadCodexSdk;
	loadQoder?: typeof loadQoderSdk;
}

// `--help` 探测按二进制路径缓存：一次派发链里可能被问多次（预检、重试、报告修复），
// 每次都串行 spawn 一个进程等于给每次派发加 5s 上限的额外等待；真实可用性仍由 initialize 握手决定。
//
// 上限是硬要求：键里含 cwd，而长命的 Pi 会换过很多目录——无上限的 Map 只会增不减
// （实测这类缓存被评审点名为 S7）。满 32 条后按插入序淘汰最旧的一条。
const APP_SERVER_PROBE_LIMIT = 32;
const appServerProbe = new Map<string, Promise<boolean>>();

/** 插入并保序：命中时把该键挪到最新（LRU），超上限从最旧开始淘汰。 */
export function rememberProbe(
	cache: Map<string, Promise<boolean>>,
	key: string,
	value: Promise<boolean>,
	limit = APP_SERVER_PROBE_LIMIT,
): void {
	cache.delete(key);
	cache.set(key, value);
	while (cache.size > limit) {
		const oldest = cache.keys().next().value;
		if (oldest === undefined) break;
		cache.delete(oldest);
	}
}

/** 只读快照，给用例断言"不会无限长"；生产代码不要用它做判断。 */
export function appServerProbeSize(): number {
	return appServerProbe.size;
}

async function appServerAvailable(launch: AppServerLaunch): Promise<boolean> {
	const key = `${launch.bin}\u0000${launch.cwd}`;
	const cached = appServerProbe.get(key);
	if (cached) {
		rememberProbe(appServerProbe, key, cached); // 命中即提升为最近使用
		return cached;
	}
	const probe = probeAppServer(launch);
	rememberProbe(appServerProbe, key, probe);
	// 失败不缓存，避免一次环境抖动（比如 PATH 还没就绪）永久判死
	probe
		.then((ok) => {
			if (!ok) appServerProbe.delete(key);
		})
		.catch(() => appServerProbe.delete(key));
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

const APP_SERVER_PROBE_FAILED = "Codex app-server --help failed";

function execFallback(reason: string) {
	return { selection: { name: "exec", reason } as const };
}

function sdkLoadFailure(sdkName: "sdk-codex" | "sdk-qoder", error: unknown): string {
	const detail = error instanceof Error ? error.message : String(error);
	return `${sdkName} 加载失败: ${detail}`;
}

async function resolveCodexTransport(options: TransportOptions, transport: TransportOptions["transport"]) {
	if (transport === "sdk-qoder") return execFallback("sdk-qoder cannot run codex");
	const env = options.env ?? process.env;
	if (!transport || transport === "app-server") {
		const launch = options.appServer ?? { bin: resolveBin("codex") ?? "codex", cwd: process.cwd(), env };
		// 自动模式先看本次启动使用的账户。显式请求保留只探测 CLI 的行为。
		if (!transport && !codexLoggedIn(launch.env ?? env)) return execFallback("Codex 未登录（auth.json 缺失或为空）");
		if (await appServerAvailable(launch)) return { selection: { name: "app-server" } as const, appServer: launch };
		if (transport) return execFallback(APP_SERVER_PROBE_FAILED);
	}

	try {
		const codex = await (options.loadCodex ?? loadCodexSdk)();
		return { selection: { name: "sdk-codex" } as const, codex };
	} catch (error) {
		// 自动 Codex 已经探测过 app-server，保留两级失败才能定位具体问题。
		const reason = sdkLoadFailure("sdk-codex", error);
		return execFallback(transport ? reason : `${APP_SERVER_PROBE_FAILED}，${reason}`);
	}
}

async function resolveQoderTransport(options: TransportOptions, transport: TransportOptions["transport"]) {
	if (transport && transport !== "sdk" && transport !== "sdk-qoder") return execFallback(`${transport} cannot run qoder`);
	if (!transport) {
		const env = options.env ?? process.env;
		const hasPat = Boolean(env.QODERCN_PERSONAL_ACCESS_TOKEN?.trim() || env.QODER_PERSONAL_ACCESS_TOKEN?.trim());
		// 没有 PAT 就没法起 daemon（鉴权在 startDaemon 那一层），直接 exec 并说明原因
		if (!hasPat) return execFallback("Qoder 缺少 PAT 凭据");
		// 与 codex 同口径：默认常驻，只有常驻跑不起来才退 exec，且必须写原因。
		try {
			const qoder = await (options.loadQoder ?? loadQoderSdk)();
			return { selection: { name: "sdk-qoder" } as const, qoder };
		} catch (error) {
			return execFallback(sdkLoadFailure("sdk-qoder", error));
		}
	}
	// daemon 会跨任务存活，现有租约只跟踪每次派发的子进程，无法约束它。
	if (options.sharedLeases ?? loadAgentsConfig().sharedLeases) return execFallback("Qoder daemon 未绑定共享租约");

	try {
		const qoder = await (options.loadQoder ?? loadQoderSdk)();
		return { selection: { name: "sdk-qoder" } as const, qoder };
	} catch (error) {
		return execFallback(sdkLoadFailure("sdk-qoder", error));
	}
}

async function resolveTransport(options: TransportOptions) {
	const { agent, transport } = options;
	if (transport === "exec") return { selection: { name: "exec" } as const };
	if (options.extraWriteRoots?.length) return execFallback("extra roots require exec");
	// 通用 sdk 偏好由各 agent 分支解析到自己的适配器。
	return agent === "codex" ? resolveCodexTransport(options, transport) : resolveQoderTransport(options, transport);
}

/** 只检查凭据文件存在且非空，自动选路没有理由读取其中的 token。 */
function codexLoggedIn(env: NodeJS.ProcessEnv): boolean {
	try {
		const auth = statSync(join(env.CODEX_HOME || join(env.HOME || homedir(), ".codex"), "auth.json"));
		return auth.isFile() && auth.size > 0;
	} catch {
		return false;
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
		env: { ...(options.env ?? process.env), ...spawn.envExtra },
		extraWriteRoots: spawn.extraWriteRoots,
		sharedLeases: spawn.lease ? true : options.sharedLeases,
		appServer:
			spawn.agent === "codex" && (!options.transport || options.transport === "app-server")
				? (options.appServer ?? appServerLaunch(spawn, options.env ?? process.env))
				: undefined,
	});
	if ("appServer" in resolved && resolved.appServer) {
		const outputSchema: unknown = spawn.outputSchema ? JSON.parse(readFileSync(spawn.outputSchema, "utf8")) : undefined;
		const deadline = spawn.timeoutMs > 0 ? AbortSignal.timeout(spawn.timeoutMs) : undefined;
		const signal = deadline && spec.signal ? AbortSignal.any([deadline, spec.signal]) : (deadline ?? spec.signal);
		try {
			const connection = await startAppServer({ ...resolved.appServer, signal });
			return {
				selection: resolved.selection,
				// This standalone adapter owns its process because it has no Pi session pool.
				events: (async function* () {
					try {
						yield* runAppServerTurn(connection, {
							...spec,
							outputSchema,
							forkFrom: spawn.planOnly ? spec.resume : undefined,
							// 模型目录不可见时会退回服务端默认模型：把原因带到事件里，别让人以为跑的是 sol。
							onModelFallback: (reason: string) => spawn.onModelFallback?.(reason),
						});
					} finally {
						connection.close();
					}
				})(),
			};
		} catch (error) {
			signal?.throwIfAborted();
			return runExec(runner, spawn, `app-server initialization failed: ${String(error)}`);
		}
	}
	if ("codex" in resolved && resolved.codex) {
		return { selection: resolved.selection, events: runCodexSdk(resolved.codex, spec) };
	}
	if ("qoder" in resolved && resolved.qoder && spec.qoder) {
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
	const reason =
		resolved.selection.name === "exec"
			? "reason" in resolved.selection
				? resolved.selection.reason
				: undefined
			: "sdk-qoder requires a profile and CN CLI path";
	return runExec(runner, spawn, reason);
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
	result.transport = "exec";
	if (reason !== undefined) result.transportFallback = reason;
	return { selection: { name: "exec", ...(reason === undefined ? {} : { reason }) }, result };
}
