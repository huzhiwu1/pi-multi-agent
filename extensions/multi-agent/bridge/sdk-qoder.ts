import { importSdk } from "../core/sdk-install.js";
import type { MountedMcpServers } from "../core/mount.js";
import { reportServerMount } from "./report-mcp.js";
import { createHash } from "node:crypto";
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
			/**
			 * MCP 工具的审批策略。非交互会话**没有审批面**，不显式 always_allow 就等于"自动拒绝"——
			 * 实测：`submit_report` 与 `chrome-devtools` 的工具全被拒（"this session has no approval surface"）。
			 */
			mcpToolPolicies?: Record<string, { name: string; permission_policy: "always_allow" | "always_ask" | "always_deny" }[]>;
			/** CLI 的 stderr：MCP server 起不来只在这里说，必须接住（否则只能靠回执反推）。 */
			stderr?: (data: string) => void;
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
	/** CLI 的 stderr：MCP server 起不来只在这里说，必须接住（否则只能靠回执反推）。 */
	stderr?: (data: string) => void;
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
	// 裸导入找不到时回落到 <PI_AGENT_DIR>/sdk（由 /agent setup 菜单或 /agent-sdk 安装）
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

interface DaemonSlot {
	sdk: QoderSdkLike;
	entry: Promise<DaemonHandle>;
	/** 启动是否已完成：命中 true 才是"真复用既有 daemon"，否则只是"搭上同一趟启动" */
	ready: boolean;
	/** 首次 startDaemon 的耗时：复用命中时沿用，用来证明"这笔只付过一次" */
	handshakeMs?: number;
	/** 最后一次被复用的时刻：空闲回收的依据（daemon 跨任务存活，槽位不能只增不减） */
	lastUsedAt: number;
}
const daemons = new Map<string, DaemonSlot>();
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

/**
 * 凭据指纹：daemon 只能绑定一份 token，而 token 可能在同一个 profile 下被换掉。
 * 用 sha256 前 8 位做键的后缀——足够区分，也不会把 token 写进任何地方。
 */
function credentialFingerprint(options: QoderRunOptions): string {
	const token = options.envExtra?.QODERCN_PERSONAL_ACCESS_TOKEN ?? options.envExtra?.QODER_PERSONAL_ACCESS_TOKEN ?? "";
	if (!token) return "notoken";
	return createHash("sha256").update(token).digest("hex").slice(0, 8);
}

interface BorrowedDaemon {
	daemon: object;
	/** true = 命中一个已经起好的 daemon（真复用）；false = 本次才启动，或只是搭上同一趟启动 */
	warm: boolean;
	handshakeMs?: number;
}

/** 测试用入口：只暴露"借用 daemon + 就绪/耗时"的判定，不经过完整 query。 */
export async function readyDaemonForTest(sdk: QoderSdkLike, options: QoderRunOptions): Promise<BorrowedDaemon> {
	return getDaemon(sdk, options);
}
/**
 * 测试用：把"现在"作为参数传入，而不是改全局 Date.now。
 * 全局 Date.now 篡改会污染并发跑的其它文件（实测：app-server 用例集体超时）。
 */
export async function reapIdleForTest(now: number): Promise<void> {
	return reapIdleDaemons(now);
}
export function daemonSlotCountForTest(): number {
	return daemons.size;
}

/**
 * 空闲 daemon 回收：换 profile / configDir / 凭据都会产生新键，旧槽位与它背后的
 * daemon 进程就再也没人用了——不回收的话这张表只增不减（Pi 的 AGENTS.md 明确禁止
 * 模块级强引用缓存）。用「下次借用时顺手扫」而不是定时器：不留 keep-alive，
 * 也不会在 Pi 空闲时突然杀进程。
 */
const DAEMON_IDLE_MS = 30 * 60_000;
async function reapIdleDaemons(now = Date.now()): Promise<void> {
	for (const [key, slot] of [...daemons]) {
		if (now - slot.lastUsedAt < DAEMON_IDLE_MS) continue;
		daemons.delete(key);
		try {
			const { pid } = await slot.entry;
			await slot.sdk.shutdownDaemon();
			if (pid !== undefined) unregisterDaemons([pid]);
		} catch {
			/* daemon 已经自己退出了：槽位删掉即可，不需要再报错 */
		}
	}
}

async function getDaemon(sdk: QoderSdkLike, options: QoderRunOptions): Promise<BorrowedDaemon> {
	if (pendingShutdown) await pendingShutdown;
	await reapIdleDaemons();
	// 键里带 configDir（换隔离目录=另一个账户环境）+ 凭据指纹（换 PAT=另一个凭证）。
	// 不带凭据指纹时，同一 profile 改过 token 仍会复用绑着旧 token 的 daemon。
	const key = `${options.profile}::${options.configDir ?? ""}::${credentialFingerprint(options)}`;
	const cached = daemons.get(key);
	if (cached) {
		cached.lastUsedAt = Date.now();
		const handle = await cached.entry;
		return {
			daemon: handle.daemon,
			// ready=true 才是"上次已经起好、这次只是连上去"
			warm: cached.ready,
			...(cached.handshakeMs !== undefined ? { handshakeMs: cached.handshakeMs } : {}),
		};
	}
	const slot: DaemonSlot = {
		sdk,
		entry: Promise.resolve().then(() => startDaemonTracked(sdk, options)),
		ready: false,
		lastUsedAt: Date.now(),
	};
	const startedAt = Date.now();
	daemons.set(key, slot);
	try {
		const handle = await slot.entry;
		slot.ready = true;
		slot.handshakeMs = Date.now() - startedAt;
		return { daemon: handle.daemon, warm: false, handshakeMs: slot.handshakeMs };
	} catch (error) {
		if (daemons.get(key) === slot) daemons.delete(key);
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
	const borrowed = await getDaemon(sdk, options);
	const daemon = borrowed.daemon;
	const prompt = createPrompt(spec.prompt);
	const query = sdk.query({ prompt, options: buildQoderQueryOptions(spec, options, daemon) });
	const cancel = async () => {
		try {
			await query.interrupt();
		} finally {
			prompt.close();
		}
	};
	return {
		events: mapMessages(query, prompt.close),
		steer: prompt.push,
		deliver: prompt.deliver,
		cancel,
		close: prompt.close,
		warm: borrowed.warm,
		...(borrowed.handshakeMs !== undefined ? { handshakeMs: borrowed.handshakeMs } : {}),
	};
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

/**
 * 把 attempt 侧的 options 折叠成 SDK 的 query options（qoder 分支专用）。
 *
 * 为什么放在这里：`sdk-attempt.ts` 已经顶到 450 行上限（lint 硬约束），
 * 这段是纯参数映射、无副作用，放到 SDK 适配层更合适；顺带让"报告通道挂载"与
 * "SDK 参数"在同一个文件里可见，不会有人加参数时漏掉 MCP 这一项。
 */
export function qoderAttemptOptions(
	options: {
		profileName?: string;
		resume?: string;
		forkFrom?: string;
		configDir?: string;
		envExtra?: Record<string, string>;
		modelSpec?: { effort?: string; contextWindow?: number; model?: string };
		maxTools?: number;
		sandbox?: string;
		runDir?: string;
		mountedMcp?: { servers?: MountedMcpServers };
		stderr?: (data: string) => void;
	},
	agent: string,
	executable: string,
): QoderRunOptions {
	// 审批策略必须写在**每个 server 自己的 `tools` 里**：SDK 是从 `mcpServers[s].tools`
	// 推导 `mcpToolPolicies` 的（顶层同名选项会被忽略——实测 06dc6ab 那条修法就是这么失效的）。
	const allowAll = [{ name: "*", permission_policy: "always_allow" as const }];
	const withPolicy = <T extends object>(server: T) => ({ ...server, tools: allowAll });
	const mcpServers = Object.fromEntries(
		Object.entries({
			...(options.mountedMcp?.servers ?? {}),
			...(reportServerMount({ runDir: options.runDir, ...(options.mountedMcp ? { mountedMcp: options.mountedMcp } : {}) }) ?? {}),
		}).map(([name, server]) => [name, withPolicy(server as object)]),
	) as Record<string, { command: string; args?: string[]; env?: Record<string, string>; tools: typeof allowAll }>;
	return {
		profile: options.profileName ?? agent,
		// 非交互派发没有审批面：显式 always_allow，否则工具调用被自动拒绝（实测 submit_report 就这样丢了）。
		// 通配 `*` 表示该 server 的全部工具；需要收紧时改这里即可（单一位置）。
		...(Object.keys(mcpServers).length
			? {
					mcpToolPolicies: Object.fromEntries(
						Object.keys(mcpServers).map((name) => [name, [{ name: "*", permission_policy: "always_allow" as const }]]),
					),
				}
			: {}),
		pathToQoderCLIExecutable: executable,
		...(options.resume ? { resume: options.resume } : {}),
		...(options.forkFrom ? { fork: true } : {}),
		...(options.configDir ? { configDir: options.configDir } : {}),
		...(Object.keys(mcpServers).length ? { mcpServers } : {}),
		...(options.envExtra ? { envExtra: options.envExtra } : {}),
		...(options.stderr ? { stderr: options.stderr } : {}),
		...(options.modelSpec?.effort ? { effort: options.modelSpec.effort } : {}),
		...(options.modelSpec?.contextWindow ? { contextWindow: options.modelSpec.contextWindow } : {}),
		...(options.maxTools ? { maxTurns: options.maxTools } : {}),
		...(options.sandbox === "read" ? { readOnly: true } : {}),
	};
}
