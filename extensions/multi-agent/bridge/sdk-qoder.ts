import { importSdk } from "../core/sdk-install.js";
import type { MountedMcpServers } from "../core/mount.js";
import { registerDaemon, unregisterDaemons } from "../core/daemon-registry.js";
import { bareQoderPids } from "../core/reap-daemons.js";
import type { AgentEvent, SdkRunSpec } from "./transport.js";

const permissionModes = {
	read: "default",
	workspace: "acceptEdits",
	full: "bypassPermissions",
} as const;

interface UserMessage {
	type: "user";
	message: { role: "user"; content: string };
	parent_tool_use_id: null;
}

interface QoderMessage {
	type: string;
	session_id?: string;
	message?: { content?: { type: string; text?: string }[] };
	is_error?: boolean;
	total_credits?: number;
	terminal_reason?: string;
}

interface QoderQuery extends AsyncIterable<QoderMessage> {
	interrupt(): Promise<unknown>;
}

export interface QoderSdkLike {
	accessTokenFromEnv(name: string): unknown;
	startDaemon(options: { auth: unknown; pathToQoderCLIExecutable: string }): Promise<object>;
	shutdownDaemon(): Promise<unknown>;
	query(input: {
		prompt: AsyncIterable<UserMessage>;
		options: {
			daemon: object;
			model?: string;
			cwd: string;
			permissionMode: (typeof permissionModes)[keyof typeof permissionModes];
			resume?: string;
			forkSession?: boolean;
			env?: Record<string, string | undefined>;
			mcpServers?: MountedMcpServers;
			strictMcpConfig?: boolean;
			extraArgs?: Record<string, string | null>;
			allowedTools?: string[];
			disallowedTools?: string[];
			maxTurns?: number;
			canUseTool?: (tool: { name: string }) => Promise<{ behavior: "allow" | "deny"; message?: string }>;
		};
	}): QoderQuery;
}

export interface QoderRunOptions {
	profile: string;
	pathToQoderCLIExecutable: string;
	auth?: unknown;
	/** 续跑会话 id（SDK options.resume） */
	resume?: string;
	/** 配合 resume：从历史点分叉（SDK options.forkSession） */
	fork?: boolean;
	/** 隔离配置根，映射到 QODERCN_CONFIG_DIR（官方文档字段） */
	configDir?: string;
	/** The run snapshot keeps SDK and exec fallback on the same reviewed servers. */
	mcpServers?: MountedMcpServers;
	/** 额外环境变量（不覆盖 configDir 推导出的 QODERCN_CONFIG_DIR） */
	envExtra?: Record<string, string>;
	/** 推理强度：走 extraArgs 的 --reasoning-effort（官方 CLI flag） */
	effort?: string;
	/** 上下文窗口：同样走官方 CLI flag --context-window（正整数） */
	contextWindow?: number;
	/** 工具轮数上限（SDK maxTurns；注意与 exec 的 maxTools 语义不同） */
	maxTurns?: number;
	/** 只读：靠 allowedTools 白名单 + 写类工具禁用 + canUseTool 兜底 */
	readOnly?: boolean;
}

/** 只读档允许的工具（官方文档示例用 Read/Grep；Glob 只读） */
const READ_ONLY_TOOLS = ["Read", "Grep", "Glob"];
const WRITE_TOOLS = ["Write", "Edit", "MultiEdit", "NotebookEdit", "Bash"];

/**
 * 把「我们的传输参数」翻译成 qoder SDK 的 query options。
 * 单独导出是为了能单测：每条映射都能对上一个公开字段名。
 */
export function buildQoderQueryOptions(
	spec: SdkRunSpec,
	options: QoderRunOptions,
	daemon: object,
): Parameters<QoderSdkLike["query"]>[0]["options"] {
	const queryOptions: Parameters<QoderSdkLike["query"]>[0]["options"] = {
		daemon,
		model: spec.model,
		cwd: spec.cwd,
		permissionMode: permissionModes[options.readOnly ? "read" : spec.sandbox],
	};
	if (options.resume) {
		queryOptions.resume = options.resume;
		if (options.fork) queryOptions.forkSession = true;
	}
	// env / configDir **不能**在这里传：daemon 绑定后的 query 会直接报
	// "options.env is part of startDaemon() configuration and cannot be overridden by a daemon-bound Query."
	// 它们属于 daemon 启动参数，见 daemonEnv()。
	// SDK options preserve the transport boundary and match the exec strict-config policy.
	if (options.mcpServers) {
		queryOptions.mcpServers = options.mcpServers;
		// 只在我们显式托管时才收紧；否则让 SDK 合并用户自己的 MCP（browser / 搜索等）
		queryOptions.strictMcpConfig = process.env.PI_MULTI_AGENT_STRICT_MCP === "1";
	}
	// 两个都走官方 CLI flag；合并成一个 extraArgs，避免后写的覆盖前面的
	const extraArgs: Record<string, string> = {
		...(options.effort ? { "reasoning-effort": options.effort } : {}),
		...(options.contextWindow ? { "context-window": String(options.contextWindow) } : {}),
	};
	if (Object.keys(extraArgs).length) queryOptions.extraArgs = extraArgs;
	if (options.maxTurns && options.maxTurns > 0) queryOptions.maxTurns = options.maxTurns;
	if (options.readOnly) {
		queryOptions.allowedTools = [...READ_ONLY_TOOLS];
		queryOptions.disallowedTools = [...WRITE_TOOLS];
		queryOptions.canUseTool = async (tool) => {
			const name = tool?.name ?? "";
			return WRITE_TOOLS.includes(name) ? { behavior: "deny", message: `${name} 在只读派发中不可用` } : { behavior: "allow" };
		};
	}
	return queryOptions;
}

export async function loadQoderSdk(): Promise<QoderSdkLike> {
	// 裸导入找不到时回落到 <PI_AGENT_DIR>/sdk（由 /agent-setup 菜单或 /agent-sdk 安装）
	const sdk = (await importSdk("qoder")) as Partial<QoderSdkLike>;
	for (const method of ["accessTokenFromEnv", "startDaemon", "shutdownDaemon", "query"] as const) {
		if (typeof sdk[method] !== "function") throw new Error(`incompatible SDK: missing ${method}`);
	}
	return sdk as QoderSdkLike;
}

/**
 * daemon 级环境：configDir 是显式声明的隔离根，优先级最高（先铺 envExtra 再覆盖）。
 * 反过来的顺序会让调用方传一个同名环境变量就悄悄换掉隔离目录——事后极难查。
 */
function daemonEnv(options: QoderRunOptions): Record<string, string> {
	return {
		...(options.envExtra ?? {}),
		...(options.configDir ? { QODERCN_CONFIG_DIR: options.configDir } : {}),
	};
}

const daemons = new Map<string, { sdk: QoderSdkLike; entry: Promise<DaemonHandle> }>();
interface DaemonHandle {
	daemon: object;
	pid?: number;
}
let pendingShutdown: Promise<void> | undefined;

/**
 * SDK 返回的 Daemon 对象里没有 pid（dist/daemon/start-daemon.d.ts 只暴露 state/session 等），
 * 而起前/起后各扫一次 /proc 取差集是**唯一**能拿到 pid 的办法。没有 pid 就没法证明"这个 daemon
 * 的主人死了"，自动回收就只能退回 ppid=1 启发式，那个判据杀错过东西（见 I-004 的同类坑）。
 */
async function startDaemonTracked(sdk: QoderSdkLike, options: QoderRunOptions): Promise<DaemonHandle> {
	const before = bareQoderPids();
	const env = daemonEnv(options);
	try {
		const daemon = await sdk.startDaemon({
			auth: options.auth ?? sdk.accessTokenFromEnv("QODERCN_PERSONAL_ACCESS_TOKEN"),
			pathToQoderCLIExecutable: options.pathToQoderCLIExecutable,
			...(Object.keys(env).length ? { env } : {}),
		});
		const pid = [...bareQoderPids()].find((candidate) => !before.has(candidate));
		if (pid !== undefined) registerDaemon({ pid, profile: options.profile, configDir: options.configDir });
		return { daemon, pid };
	} catch (error) {
		// 半途失败也可能已经把 daemon 拉起来又自己退掉；这些新出现的 pid 我们没登记成功，
		// 但可能撞上历史遗留记录，清掉免得下轮把"已死的 pid"当成可回收目标。
		unregisterDaemons([...bareQoderPids()].filter((candidate) => !before.has(candidate)));
		throw error;
	}
}

async function getDaemon(sdk: QoderSdkLike, options: QoderRunOptions): Promise<object> {
	if (pendingShutdown) await pendingShutdown;
	// 键里带上 configDir：同一 profile 换了隔离目录就是另一个账户环境，不能复用旧 daemon
	const key = `${options.profile}::${options.configDir ?? ""}`;
	const cached = daemons.get(key);
	if (cached) return (await cached.entry).daemon;
	const entry = Promise.resolve().then(() => startDaemonTracked(sdk, options));
	daemons.set(key, { sdk, entry });
	try {
		return (await entry).daemon;
	} catch (error) {
		if (daemons.get(key)?.entry === entry) daemons.delete(key);
		throw error;
	}
}

export function shutdownAll(): Promise<void> {
	if (pendingShutdown) return pendingShutdown;
	const entries = [...daemons.values()];
	daemons.clear();
	pendingShutdown = (async () => {
		const handles = await Promise.allSettled(entries.map(({ entry }) => entry));
		const sdks = new Set(entries.map(({ sdk }) => sdk.shutdownDaemon));
		const outcomes = await Promise.allSettled([...sdks].map((shutdown) => Promise.resolve().then(() => shutdown())));
		// 只有确认关掉的才注销：留着记录，下一任 Pi 会把它当"主人已死的登记 daemon"回收
		unregisterDaemons(handles.flatMap((h) => (h.status === "fulfilled" && h.value.pid !== undefined ? [h.value.pid] : [])));
		const errors = outcomes.flatMap((outcome) => (outcome.status === "rejected" ? [outcome.reason] : []));
		if (errors.length) throw new AggregateError(errors, "Qoder daemon shutdown failed");
	})().finally(() => {
		pendingShutdown = undefined;
	});
	return pendingShutdown;
}

function createPrompt(initial: string) {
	const queue: { content: string; accept?: () => void; reject?: (error: Error) => void }[] = [{ content: initial }];
	let closed = false;
	let wake: (() => void) | undefined;
	return {
		push(text: string) {
			if (closed) throw new Error("Qoder prompt is closed");
			queue.push({ content: text });
			wake?.();
		},
		deliver(content: string) {
			if (closed) return Promise.reject(new Error("Qoder prompt is closed"));
			return new Promise<void>((accept, reject) => {
				queue.push({ content, accept, reject });
				wake?.();
			});
		},
		close() {
			closed = true;
			// An accepted enqueue can still lose the race with the result event.
			for (const pending of queue.splice(0)) pending.reject?.(new Error("Qoder session ended before delivery"));
			wake?.();
		},
		async *[Symbol.asyncIterator](): AsyncIterator<UserMessage> {
			while (!closed) {
				const next = queue.shift();
				if (next !== undefined) {
					next.accept?.();
					yield { type: "user", message: { role: "user", content: next.content }, parent_tool_use_id: null };
				} else {
					await new Promise<void>((resolve) => {
						wake = resolve;
					});
					wake = undefined;
				}
			}
		},
	};
}

export async function runQoderSdk(sdk: QoderSdkLike, spec: SdkRunSpec, options: QoderRunOptions) {
	const daemon = await getDaemon(sdk, options);
	const prompt = createPrompt(spec.prompt);
	const query = sdk.query({ prompt, options: buildQoderQueryOptions(spec, options, daemon) });
	const cancel = async () => {
		try {
			await query.interrupt();
		} finally {
			prompt.close();
		}
	};
	return { events: mapMessages(query, prompt.close), steer: prompt.push, deliver: prompt.deliver, cancel, close: prompt.close };
}

async function* mapMessages(query: QoderQuery, close: () => void): AsyncIterable<AgentEvent> {
	try {
		for await (const message of query) {
			switch (message.type) {
				case "system":
					if (message.session_id) yield { kind: "session.started", id: message.session_id };
					break;
				case "assistant":
					for (const block of message.message?.content ?? []) {
						if (block.type === "text" && block.text !== undefined) yield { kind: "message.delta", text: block.text };
					}
					break;
				case "result":
					if (message.total_credits !== undefined) yield { kind: "usage", costCredits: message.total_credits };
					yield {
						kind: "turn.finished",
						status: message.is_error ? (message.terminal_reason === "blocked" ? "blocked" : "failed") : "done",
						reason: message.terminal_reason,
					};
					break;
				default:
					yield { kind: "unknown", rawType: message.type, sample: "" };
			}
		}
	} finally {
		close();
	}
}
