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
import type { ExtensionState } from "../core/types.js";
import type { FoldResult } from "./journal.js";

export interface MirrorIntentFacts {
	readonly runId: string;
	readonly agent?: string;
	readonly briefRef?: string;
	readonly pid?: number;
}

export interface MirrorSettledFacts {
	readonly runId: string;
	readonly status: string;
	readonly reason?: string;
	readonly receiptRef?: string;
}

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

export function mirrorIntent(state: ExtensionState, facts: MirrorIntentFacts): Promise<void | undefined> {
	const port = state.orchestration;
	// 开关开着却没有端口 = 装配漏了：必须让它可见，否则双写静默 no-op（评审 F4）
	if (!port) {
		if (state.orchestrationEnabled) noteFailure(state, facts.runId, new Error("orchestration enabled but port missing"));
		return Promise.resolve(undefined);
	}
	return track(state, facts.runId, () => port.recordIntent(facts));
}

export function mirrorSettled(state: ExtensionState, facts: MirrorSettledFacts): Promise<void | undefined> {
	const port = state.orchestration;
	if (!port) {
		if (state.orchestrationEnabled) noteFailure(state, facts.runId, new Error("orchestration enabled but port missing"));
		return Promise.resolve(undefined);
	}
	return track(state, facts.runId, () => port.recordSettled(facts));
}

/** shutdown 用：等所有在飞的镜像写落定，最多 timeoutMs（超时不算失败，但会留一条记录）。 */
export async function flushMirror(state: ExtensionState, timeoutMs = 800): Promise<void> {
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
