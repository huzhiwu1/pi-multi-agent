/**
 * 选择两条有会话能力的传输：Codex 固定 app-server，Qoder 固定 sdk-qoder。
 * 选路同时是派发前预检：CLI、app-server 子命令与登录态任一不合格就抛出可执行修复提示，
 * 不再用另一条传输重放任务，避免同一份写操作被执行两次。
 */
import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadAgentsConfig, resolveBin } from "../core/agents-config.js";
import type { AgentName, SpawnArgs } from "../core/types.js";
import { loadQoderSdk } from "./sdk-qoder.js";

export type TransportName = "sdk-qoder" | "app-server";
export type Sandbox = "read" | "workspace" | "full";
export type AgentEvent =
	| { kind: "session.started"; id: string }
	| { kind: "turn.started"; turn: number }
	| { kind: "message.delta"; text: string }
	/** 思考块到达（不带正文）：只用于刷新心跳相位，避免长思考被判卡住。 */
	| { kind: "thinking.delta" }
	/** 工具摘要只放定位信息，不放 input 全文（会带出密钥与文件正文）。 */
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
	effort?: string;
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
}

type AppServerLaunch = { bin: string; cwd: string; env?: NodeJS.ProcessEnv };
type AppServerProbe = { ok: true } | { ok: false; error: string };

export interface TransportOptions {
	agent: AgentName;
	env?: NodeJS.ProcessEnv;
	/** "sdk" 是 profile 的人话别名：Codex 归一为 app-server，Qoder 归一为 sdk-qoder。 */
	transport?: TransportName | "sdk";
	appServer?: AppServerLaunch;
	sharedLeases?: boolean;
	loadQoder?: typeof loadQoderSdk;
}

// 探测成功才缓存；失败可能来自尚未安装、PATH 未就绪或升级过程中，缓存失败会把可修复状态判死。
// Map 必须有硬上限：cwd 是键的一部分，长命 Pi 会经过很多目录。满 32 条按 LRU 淘汰。
const APP_SERVER_PROBE_LIMIT = 32;
const appServerProbe = new Map<string, Promise<AppServerProbe>>();

export function rememberProbe<T>(cache: Map<string, Promise<T>>, key: string, value: Promise<T>, limit = APP_SERVER_PROBE_LIMIT): void {
	cache.delete(key);
	cache.set(key, value);
	while (cache.size > limit) {
		const oldest = cache.keys().next().value;
		if (oldest === undefined) break;
		cache.delete(oldest);
	}
}

/** 只给用例读取缓存大小；生产选路不能拿缓存条数推断可用性。 */
export function appServerProbeSize(): number {
	return appServerProbe.size;
}

async function appServerAvailable(launch: AppServerLaunch): Promise<AppServerProbe> {
	const key = `${launch.bin}\u0000${launch.cwd}`;
	const cached = appServerProbe.get(key);
	if (cached) {
		rememberProbe(appServerProbe, key, cached);
		return cached;
	}
	const probe = probeAppServer(launch);
	rememberProbe(appServerProbe, key, probe);
	void probe.then((result) => {
		if (!result.ok) appServerProbe.delete(key);
	});
	return probe;
}

async function probeAppServer(launch: AppServerLaunch): Promise<AppServerProbe> {
	return new Promise((resolve) => {
		execFile(
			launch.bin,
			["app-server", "--help"],
			{ cwd: launch.cwd, env: launch.env, timeout: 5_000, killSignal: "SIGKILL" },
			(error) => {
				if (!error) return resolve({ ok: true });
				const detail = error.message;
				if ((error as NodeJS.ErrnoException).code === "ENOENT") {
					return resolve({
						ok: false,
						error: `Codex CLI 不存在或不可执行：${launch.bin}。请安装 Codex CLI，或运行 /agent bin codex <可执行文件路径> 后重试。`,
					});
				}
				return resolve({
					ok: false,
					error: `Codex CLI 不支持 app-server（app-server --help 失败：${detail}）。请升级 Codex CLI 后重试，或改派 agent: "qoder"。`,
				});
			},
		);
	});
}

async function resolveCodexTransport(options: TransportOptions, transport: TransportOptions["transport"]) {
	if (transport === "sdk-qoder") throw new Error('sdk-qoder 不能运行 codex；请改用 transport: "app-server"，或改派 agent: "qoder"。');
	const env = options.env ?? process.env;
	const launch = options.appServer ?? { bin: resolveBin("codex") ?? "codex", cwd: process.cwd(), env };
	const probe = await appServerAvailable(launch);
	if (!probe.ok) throw new Error(probe.error);
	if (!codexLoggedIn(launch.env ?? env))
		throw new Error("Codex 未登录（auth.json 缺失或为空）。请运行 codex login，或用 /agent profile 选择已登录的 profile 后重试。");
	return { selection: { name: "app-server" } as const, appServer: launch };
}

async function resolveQoderTransport(options: TransportOptions, transport: TransportOptions["transport"]) {
	if (transport === "app-server") throw new Error('app-server 不能运行 qoder；请改用 transport: "sdk-qoder"，或改派 agent: "codex"。');
	if (options.sharedLeases ?? loadAgentsConfig().sharedLeases)
		throw new Error('Qoder daemon 未绑定共享租约。请关闭 sharedLeases 后重试，或改派 agent: "codex"。');
	const env = options.env ?? process.env;
	if (!env.QODERCN_PERSONAL_ACCESS_TOKEN?.trim() && !env.QODER_PERSONAL_ACCESS_TOKEN?.trim())
		throw new Error('Qoder 缺少 PAT 凭据。请设置 QODERCN_PERSONAL_ACCESS_TOKEN，或改派 agent: "codex"。');
	try {
		const qoder = await (options.loadQoder ?? loadQoderSdk)();
		return { selection: { name: "sdk-qoder" } as const, qoder };
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(`sdk-qoder 加载失败：${detail}。请检查 Qoder SDK 安装与凭据，或改派 agent: "codex"。`);
	}
}

async function resolveTransport(options: TransportOptions) {
	return options.agent === "codex"
		? resolveCodexTransport(options, options.transport)
		: resolveQoderTransport(options, options.transport);
}

/** 只检查凭据文件存在且非空；选路没有理由读取其中的 token。 */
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
		// 挂载 home 必须覆盖 profile env，否则预检与实际启动可能使用不同账户。
		env: { ...env, ...spawn.envExtra, ...(spawn.configDir ? { CODEX_HOME: spawn.configDir } : {}) },
	};
}

export async function selectTransport(options: TransportOptions): Promise<TransportSelection> {
	return (await resolveTransport(options)).selection;
}
