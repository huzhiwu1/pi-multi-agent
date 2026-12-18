/**
 * 双写（B1b）：真实派发在里程碑上往编排日志里追加终态。
 *
 * 为什么 best-effort：`receipt` 仍是唯一对外终态（SPEC-001）。端口不在/只读/抛错绝不能把派发
 * 搞失败——那是拿观测设施换主链路。但**失败必须可见且可定位**：计数 + 最近 N 条（带 runId）。
 *
 * 为什么用 in-flight 队列：`void mirrorSettled(...)` 之后进程若立刻退出（一次性 CLI / shutdown），
 * 条目会丢且不可见（评审 F2）。所以写操作登记到 state.orchestrationPending，
 * 由 session_shutdown 带超时等待——收口而不是 await 在派发路径上。
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionState } from "../core/types.js";
import { orchestrationForcedOff } from "./paths.js";
import type { FoldResult } from "./journal.js";
import type { SettledFacts } from "./port.js";

export interface MirrorIntentFacts {
	readonly runId: string;
	readonly agent?: string;
	readonly briefRef?: string;
	readonly pid?: number;
}

/** 与 port 的 SettledFacts 同一张表（单一源原则）；mirror 只是把事实原样传给端口。 */
export type MirrorSettledFacts = SettledFacts;

export interface MirrorFailureRecord {
	readonly runId: string;
	readonly error: string;
	readonly at: number;
}

/** 最近失败的环形上限：够定位问题，又不会无限长（仓库规矩：模块级状态必须有界）。 */
const RECENT_LIMIT = 20;

function noteFailure(state: ExtensionState, runId: string, error: unknown): void {
	const message = error instanceof Error ? error.message : String(error);
	state.orchestrationMirrorFailures = (state.orchestrationMirrorFailures ?? 0) + 1;
	state.orchestrationMirrorLastError = message;
	const recent = state.orchestrationMirrorRecent ?? [];
	// 只留最近 N 条：count 与 lastError 不配对时，靠这个列表定位是哪几条
	state.orchestrationMirrorRecent = [...recent, { runId, error: message, at: Date.now() }].slice(-RECENT_LIMIT);
}

/** 登记一次写操作，让 shutdown 有机会等它落定；返回原始 promise 供测试 await。 */
function track<T>(state: ExtensionState, runId: string, work: () => Promise<T>): Promise<T | undefined> {
	const promise = work().catch((error: unknown) => {
		noteFailure(state, runId, error);
		return undefined;
	});
	const pending = state.orchestrationPending;
	if (pending) {
		pending.add(promise);
		void promise.finally(() => pending.delete(promise));
	}
	return promise;
}

export interface EnsurePortOptions {
	/**
	 * 调用方的主链契约必须落盘（提问通道的账本就是编排日志）时才传 true：
	 * 默认关的会话在这条路径上按需打开端口，而不是直接判"不可用"。
	 * 2026-12-18 事故：提问默认开 + 编排默认关，导致 blocked/partial 报告一律
	 * `question persistence failed: orchestration port unavailable`，整轮 run 被判 failed。
	 */
	readonly onDemand?: boolean;
}

/**
 * 惰性自愈：开关开着却没有端口时，就地补一次打开。
 *
 * 为什么不假设入口一定开过：`/reload`、切会话、异常退出都可能让"开关=开"与"端口=有"不同步，
 * 而双写是派发路径上的东西——它必须自己保证能工作，而不是依赖启动钩子的时序。
 * 只尝试一次（成功或失败都写进 state），不做重试风暴。
 */
let lazyOpen: Promise<void> | undefined;
export async function ensureOrchestrationPort(state: ExtensionState, options: EnsurePortOptions = {}): Promise<boolean> {
	if (state.orchestration) return true;
	if (state.orchestrationUnavailable) return false;
	// 默认关可以被 onDemand 越过；显式关（env=0 或本会话 /codex orchestration off）必须尊重。
	const allowClosed = options.onDemand === true && !state.orchestrationExplicitOff && !orchestrationForcedOff();
	if (!state.orchestrationEnabled && !allowClosed) return false;
	lazyOpen ??= (async () => {
		const { enableOrchestration } = await import("./enable.js");
		// 用打开时记下的 cwd，其次会话 cwd：process.cwd() 未必等于会话 cwd（数据任务/临时目录场景实测会
		// 算出第二个存储根，于是"日志里查不到这条派发"，跨会话也答不到写进另一根的提问）。
		// 首次按需打开时 orchestrationCwd 还没写过，所以必须优先取 session 的 cwd 而不是 process.cwd()。
		const cwd = state.orchestrationCwd ?? state.uiCtx?.cwd ?? state.lastCtx?.cwd ?? process.cwd();
		const result = await enableOrchestration(state, cwd);
		if (!result.ok) state.orchestrationUnavailable = result.message;
	})().finally(() => {
		lazyOpen = undefined;
	});
	await lazyOpen;
	return Boolean(state.orchestration);
}

/**
 * shutdown 用：先等"自愈"这一趟走完，再 flush 在飞写。
 *
 * 顺序反了会出事：自愈是真实 I/O（import + open），若它还在飞，mirror* 的登记点排在 flush 之后，
 * flush 会"看起来没有在飞的写"直接返回；随后 close 跳过（state.orchestration 还没赋值），
 * 自愈完成又把端口塞回 state —— 端口泄漏、下个会话判"已开过"不再重开、在飞的那条写到已关端口上。
 */
export async function settleLazyOpen(timeoutMs = 3_000): Promise<void> {
	if (!lazyOpen) return;
	await Promise.race([lazyOpen, new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref?.())]);
}

/** 只读是**正常状态**（同仓库另一个 Pi 正在用这份日志）：不写、也不算失败。 */
function readOnlyNow(state: ExtensionState): boolean {
	return state.orchestrationReadOnly !== undefined;
}

/**
 * 开关关着时完成的 run：**明确记一笔**，免得事后被"丢写检测"当成真丢写。
 *
 * 为什么需要：开关关着就不会写日志，这是**预期行为**；但事后扫描只看到"磁盘有回执、日志没有"，
 * 与"双写丢了"完全一样。用户实测已因此看到过误报（能力开关一开一关之间完成的 run）。
 */
function markNotRecorded(state: ExtensionState, runId: string): void {
	const dir = state.runsDir;
	if (!dir) return;
	try {
		appendFileSync(join(dir, ".orchestration-not-recorded"), `${runId}\n`, "utf8");
	} catch {
		/* 记不上只是少一条说明，不影响任何行为 */
	}
}

export async function mirrorIntent(state: ExtensionState, facts: MirrorIntentFacts): Promise<void | undefined> {
	if (readOnlyNow(state)) return undefined;
	if (!(await ensureOrchestrationPort(state))) {
		if (!state.orchestrationEnabled) markNotRecorded(state, facts.runId);
		// 开关开着却没有端口 = 装配漏了：必须让它可见，否则双写静默 no-op（评审 F4）
		if (state.orchestrationEnabled) noteFailure(state, facts.runId, new Error("orchestration enabled but port missing"));
		return undefined;
	}
	const port = state.orchestration;
	return port ? track(state, facts.runId, () => port.recordIntent(facts)) : undefined;
}

/**
 * 把终态事实写进编排日志。
 *
 * 返回三种结果，调用方据此判断"日志是不是真的记下了"：
 *  - `undefined`：**没有尝试**（只读实例 / 编排未启用）——不是失败，也不该写进回执
 *  - `{ok:true}`：已提交
 *  - `{ok:false, reason}`：尝试了但失败（端口缺失、写盘失败…），**必须写进回执**，
 *    否则"日志是真相"就是假话（评审 2026-12-13 指出镜像此前会吞错）
 *
 * `strict`：调用方要拿结果（终态落回执前必须先知道日志写成了没有）；不传则保持
 * fire-and-forget 语义（观测设施不拖慢派发）。
 */
export async function mirrorSettled(
	state: ExtensionState,
	facts: MirrorSettledFacts,
	options: { strict?: boolean } = {},
): Promise<{ ok: boolean; reason?: string } | undefined> {
	if (readOnlyNow(state)) return undefined;
	if (!(await ensureOrchestrationPort(state))) {
		if (state.orchestrationEnabled) {
			noteFailure(state, facts.runId, new Error("orchestration enabled but port missing"));
			return { ok: false, reason: "orchestration enabled but port missing" };
		}
		markNotRecorded(state, facts.runId);
		return undefined;
	}
	const port = state.orchestration;
	if (!port) return { ok: false, reason: "port missing" };
	if (!options.strict) {
		void track(state, facts.runId, () => port.recordSettled(facts));
		return { ok: true };
	}
	try {
		await port.recordSettled(facts);
		return { ok: true };
	} catch (error) {
		noteFailure(state, facts.runId, error);
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
}

/** shutdown 用：等所有在飞的镜像写落定，最多 timeoutMs（超时不算失败，但会留一条记录）。 */
export async function flushMirror(state: ExtensionState, timeoutMs = 800): Promise<void> {
	// 先让出一个微任务：mirror* 是 async（前面有 ensurePort 的 await），登记可能还没发生。
	// 少了这一下，shutdown 时会"看起来没有在飞的写"而直接返回——正好丢掉最后一条终态。
	await Promise.resolve();
	const pending = state.orchestrationPending;
	if (!pending || pending.size === 0) return;
	await Promise.race([Promise.allSettled([...pending]), new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref?.())]);
}

export type Reconciliation = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/**
 * 对账（B1 的验收门）：回执里的终态必须与日志里该 run 的终态一致。
 * 只比**契约**（存在性 + status），不比时间戳/字段顺序。
 * 注意：skip 路径根本不写回执，调用方必须先把它们排除（否则门第一天就红）。
 */
export function reconcileReceipt(receiptStatus: string, fold: FoldResult, runId: string): Reconciliation {
	if (fold.status === "log-incomplete") return { ok: false, reason: `日志不完整：${fold.reason}` };
	const run = fold.runs.find((item) => item.runId === runId);
	if (!run) return { ok: false, reason: `日志里没有 run ${runId}（回执说 ${receiptStatus}）` };
	if (run.phase !== "settled") return { ok: false, reason: `日志里 run ${runId} 未终结（phase=${run.phase}），回执说 ${receiptStatus}` };
	if (run.status !== receiptStatus) return { ok: false, reason: `终态不一致：回执=${receiptStatus}，日志=${String(run.status)}` };
	return { ok: true };
}
