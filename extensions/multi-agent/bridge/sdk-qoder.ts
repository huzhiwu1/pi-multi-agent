import { importSdk } from "../core/sdk-install.js";
import type { MountedMcpServers } from "../core/mount.js";
import { reportServerMount } from "./report-mcp.js";
import { createHash } from "node:crypto";
import { delimiter, dirname } from "node:path";
import { registerDaemon, unregisterDaemons } from "../core/daemon-registry.js";
import { bareQoderPids } from "../core/reap-daemons.js";
import { approvalPolicyFromEnv, createApprovalCollector, decideApproval, type ApprovalDecisionEntry } from "../core/approval-policy.js";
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

interface QoderBlock {
	type: string;
	text?: string;
	thinking?: string;
	/** tool_use：调用名与入参 */
	id?: string;
	name?: string;
	input?: Record<string, unknown>;
	/** tool_result：与哪个 tool_use 配对、是否出错、返回内容 */
	tool_use_id?: string;
	content?: unknown;
	is_error?: boolean;
}

interface QoderMessage {
	type: string;
	session_id?: string;
	sessionId?: string;
	message?: { content?: QoderBlock[] };
	is_error?: boolean;
	total_credits?: number;
	terminal_reason?: string;
}

/**
 * 工具调用摘要：只取**定位信息**（路径/命令），不 stringify 整个 input。
 * 为什么不放全文：input 里可能是写入的文件内容、token、密码，落盘即为泄漏。
 */
function toolCallEvent(block: QoderBlock): AgentEvent {
	const input = block.input ?? {};
	const locator = input.file_path ?? input.path ?? input.notebook_path ?? input.command ?? input.pattern;
	const summary = typeof locator === "string" ? locator.slice(0, 120) : undefined;
	return { kind: "tool.call", id: block.id ?? "", name: block.name ?? "unknown", ...(summary ? { summary } : {}) };
}

/** 工具结果：实测 `is_error` 常常**不存在**，所以判据是 `!== true` 而不是 `!is_error`。 */
function toolResultEvent(block: QoderBlock): AgentEvent {
	const text = typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? "");
	const summary = text.replace(/\s+/g, " ").trim().slice(0, 120);
	return {
		kind: "tool.result",
		id: block.tool_use_id ?? "",
		ok: block.is_error !== true,
		...(summary ? { summary } : {}),
	};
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
			/** full 档附加：SDK 会据此给 CLI 加 --dangerously-skip-permissions（跳过全部权限检查）。 */
			allowDangerouslySkipPermissions?: boolean;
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
			canUseTool?: (tool: {
				name: string;
				input?: Record<string, unknown>;
			}) => Promise<{ behavior: "allow" | "deny"; message?: string }>;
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
/** 文件操作类工具：审批策略下直接放行（permissionMode=acceptEdits 已经管了文件编辑的权限）。 */
const FILE_TOOLS = ["Edit", "Write", "Read", "Grep", "Glob"];

/**
 * 把「我们的传输参数」翻译成 qoder SDK 的 query options。
 * 单独导出是为了能单测：每条映射都能对上一个公开字段名。
 *
 * approvalDecisions 是外部传入的有界收集器（createApprovalCollector），canUseTool 每次判定
 * 往里 push 一条。写档**必须**挂 canUseTool（P2 真因：不挂时 SDK 对要审批的动作无人应答，
 * 自动拒绝）；off 档只是不建收集器（runQoderSdk 里策略非 off 才建），回执不写 approvalDecisions。
 */
export function buildQoderQueryOptions(
	spec: SdkRunSpec,
	options: QoderRunOptions,
	daemon: object,
	approvalDecisions?: ApprovalDecisionEntry[],
): Parameters<QoderSdkLike["query"]>[0]["options"] {
	const queryOptions: Parameters<QoderSdkLike["query"]>[0]["options"] = {
		daemon,
		model: spec.model,
		cwd: spec.cwd,
		permissionMode: permissionModes[options.readOnly ? "read" : spec.sandbox],
	};
	// full 档：bypassPermissions 只放开普通命令，带管道/重定向的仍会被审批拦截（P2 实测）。
	// CLI 侧真正"跳过全部权限检查"的开关是 --dangerously-skip-permissions，由本字段触发。
	// 不许把 permissionMode 改成 yolo/dontAsk：daemon 只认 default|acceptEdits|auto|bypassPermissions，写别的会抛错。
	if (!options.readOnly && spec.sandbox === "full") queryOptions.allowDangerouslySkipPermissions = true;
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
	const policy = approvalPolicyFromEnv();
	if (options.readOnly) {
		queryOptions.allowedTools = [...READ_ONLY_TOOLS];
		queryOptions.disallowedTools = [...WRITE_TOOLS];
		queryOptions.canUseTool = async (tool) => {
			const name = tool?.name ?? "";
			// 只读档下写类工具始终拒绝——审批策略不改变只读语义
			if (WRITE_TOOLS.includes(name)) return { behavior: "deny", message: `${name} 在只读派发中不可用` };
			// off 档与只读白名单直接放行；其余（理论上已被 allowedTools 限制）走审批兜底。
			// 兜底不看收集器在不在：判定结果不许取决于"有没有人记账"。
			if (policy === "off" || READ_ONLY_TOOLS.includes(name)) return { behavior: "allow" };
			return toolVerdict(name, tool?.input, approvalDecisions);
		};
	} else {
		// 写档必须挂 canUseTool（P2 真因：不挂时 SDK 对要审批的动作无人应答 → 自动拒绝）。
		// 文件操作直接放行（permissionMode 管它们的权限），其余由审批策略裁决；off 档恒 deny(approval-off)。
		queryOptions.canUseTool = async (tool) => toolVerdict(tool?.name ?? "", tool?.input, approvalDecisions);
	}
	return queryOptions;
}

/**
 * canUseTool 的单次裁决：文件工具直接 allow（写档下 permissionMode 已管权限），其余把 command
 * 交给 decideApproval；每条判定 push 进 collector 留痕（allow-all 也不例外）。
 * ask-human 在非交互会话里无人可问，必须 fail-closed 成 deny（ask-human-unavailable）。
 */
async function toolVerdict(
	name: string,
	input: Record<string, unknown> | undefined,
	approvalDecisions?: ApprovalDecisionEntry[],
): Promise<{ behavior: "allow" | "deny"; message?: string }> {
	if (FILE_TOOLS.includes(name)) return { behavior: "allow" };
	const command = typeof input?.command === "string" ? input.command : name;
	const decision = decideApproval({ command });
	approvalDecisions?.push({
		tool: name,
		command,
		verdict: decision.verdict,
		reason: decision.reason,
		category: decision.category,
		transport: "sdk-qoder",
	});
	if (decision.verdict === "allow") return { behavior: "allow" };
	if (decision.verdict === "ask-human") return { behavior: "deny", message: `ask-human-unavailable: ${decision.reason}` };
	return { behavior: "deny", message: decision.reason };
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
 * daemon 级环境：configDir 是显式声明的隔离根，优先级最高（先铺继承项，再盖 envExtra，最后压 configDir）。
 * 反过来的顺序会让调用方传一个同名环境变量就悄悄换掉隔离目录——事后极难查。
 *
 * PATH 用 dirname(process.execPath) 打头是反直觉但必要：Pi 自己的 PATH 里未必有 node，
 * 用"Pi 正在用的那个 node 的目录"兜底，`node scripts/*.mjs` 才一定可解（P1 探针：node -v 127）。
 * 只传 PATH/HOME/LANG + 调用方自己的 envExtra，不整包 process.env——避免把 Pi 的其它密钥带进 agent。
 */
function daemonEnv(options: QoderRunOptions): Record<string, string> {
	const home = process.env.HOME ?? process.env.USERPROFILE;
	const inherited: Record<string, string> = {};
	if (process.env.PATH) inherited.PATH = `${dirname(process.execPath)}${delimiter}${process.env.PATH}`;
	if (home) inherited.HOME = home;
	if (process.env.LANG) inherited.LANG = process.env.LANG;
	return { ...inherited, ...(options.envExtra ?? {}), ...(options.configDir ? { QODERCN_CONFIG_DIR: options.configDir } : {}) };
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
	return token ? createHash("sha256").update(token).digest("hex").slice(0, 8) : "notoken";
}

/**
 * env 指纹：daemon 只在首启时吃 env，复用键必须感知 PATH/HOME 变化——否则换 node 版本
 * 或换 HOME 后仍会连上绑着旧 env 的 daemon（E1 分支）。sha1 前 8 位足够区分，
 * 也不会把完整 env 写进任何地方。
 */
function envFingerprint(options: QoderRunOptions): string {
	const env = daemonEnv(options);
	return createHash("sha1")
		.update(`${env.PATH ?? ""}|${env.HOME ?? ""}`)
		.digest("hex")
		.slice(0, 8);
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
export const reapIdleForTest = (now: number): Promise<void> => reapIdleDaemons(now);
export const daemonSlotCountForTest = (): number => daemons.size;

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
	// 键里带 configDir（换隔离目录=另一个账户环境）+ 凭据指纹（换 PAT=另一个凭证）
	// + env 指纹（换 PATH/HOME=另一个 shell 环境，daemon 只在首启时吃 env）。
	// 不带凭据指纹时，同一 profile 改过 token 仍会复用绑着旧 token 的 daemon。
	const key = `${options.profile}::${options.configDir ?? ""}::${credentialFingerprint(options)}::${envFingerprint(options)}`;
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
	})().finally(() => (pendingShutdown = undefined));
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
					await new Promise<void>((resolve) => (wake = resolve));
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
	// 审批留痕：非 off 档时收集每次 canUseTool 的判定，附到回执里
	const approvalDecisions = approvalPolicyFromEnv() !== "off" ? createApprovalCollector("sdk-qoder") : undefined;
	const query = sdk.query({ prompt, options: buildQoderQueryOptions(spec, options, daemon, approvalDecisions) });
	const cancel = async () => {
		try {
			await query.interrupt();
		} finally {
			prompt.close();
		}
	};
	return {
		events: mapQoderMessages(query, prompt.close),
		steer: prompt.push,
		deliver: prompt.deliver,
		cancel,
		close: prompt.close,
		warm: borrowed.warm,
		...(borrowed.handshakeMs !== undefined ? { handshakeMs: borrowed.handshakeMs } : {}),
		...(approvalDecisions ? { approvalDecisions } : {}),
	};
}

export async function* mapQoderMessages(query: AsyncIterable<QoderMessage>, close: () => void): AsyncIterable<AgentEvent> {
	// sessionId 出现在**每条**消息上（实测 2026-12-11），所以只发一次：
	// 旧实现按 `type:"system"` 判定，一个会话会重复发出 9 条 session.started。
	let announcedSession: string | undefined;
	const announce = (id: string | undefined): AgentEvent | undefined => {
		if (!id || id === announcedSession) return undefined;
		announcedSession = id;
		return { kind: "session.started", id };
	};
	try {
		for await (const message of query) {
			const started = announce(message.session_id ?? (message as { sessionId?: string }).sessionId);
			if (started) yield started;
			switch (message.type) {
				case "system":
					break;
				case "assistant":
					// content block 形状来自实测：thinking / text / tool_use（见 SPEC-OBSERVABILITY §1）
					for (const block of message.message?.content ?? []) {
						if (block.type === "text" && block.text !== undefined) yield { kind: "message.delta", text: block.text };
						else if (block.type === "thinking") yield { kind: "thinking.delta" };
						else if (block.type === "tool_use") yield toolCallEvent(block);
					}
					break;
				case "user":
					// user 消息里带的是工具结果：{ tool_use_id, content, is_error? }
					for (const block of message.message?.content ?? []) {
						if (block.type === "tool_result") yield toolResultEvent(block);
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
					// 只留类型名与键名，不留值：未知消息可能带正文与凭据。
					yield { kind: "unknown", rawType: message.type, sample: Object.keys(message).slice(0, 6).join(",") };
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
