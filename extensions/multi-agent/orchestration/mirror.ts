/**
 * 双写（B1b）：真实派发在里程碑上往编排日志里追加两条事实。
 *
 * 为什么必须 best-effort：`receipt` 仍然是唯一对外终态（SPEC-001）。若端口不在/只读/抛错就把
 * 派发本身搞失败，等于用一个观测设施换掉主链路——这是评审明确否掉的。
 *
 * 为什么失败必须可见：双写如果静默失败，日志里会**悄悄少一条事实**，而对账时会变成"发起 N 次，
 * 磁盘上 N-1 条"。所以这里把失败计数与最后一条错误留在 state 上，由 `/codex orchestration` 展示。
 *
 * 边界：本模块不判断业务状态、不改 result、不写回执；只做"把事实抄一份到日志"。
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

function noteFailure(state: ExtensionState, error: unknown): void {
	const message = error instanceof Error ? error.message : String(error);
	state.orchestrationMirrorFailures = (state.orchestrationMirrorFailures ?? 0) + 1;
	state.orchestrationMirrorLastError = message;
}

export async function mirrorIntent(state: ExtensionState, facts: MirrorIntentFacts): Promise<void> {
	const port = state.orchestration;
	if (!port) return;
	try {
		await port.recordIntent(facts);
	} catch (error) {
		noteFailure(state, error);
	}
}

export async function mirrorSettled(state: ExtensionState, facts: MirrorSettledFacts): Promise<void> {
	const port = state.orchestration;
	if (!port) return;
	try {
		await port.recordSettled(facts);
	} catch (error) {
		noteFailure(state, error);
	}
}

export type Reconciliation = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/**
 * 对账（B1 的验收门）：回执里的终态必须与日志里该 run 的终态一致。
 * 比对的是**契约**而不是实现细节：只比 status 与"存在性"，不比时间戳/字段顺序。
 */
export function reconcileReceipt(receiptStatus: string, fold: FoldResult, runId: string): Reconciliation {
	if (fold.status === "log-incomplete") return { ok: false, reason: `日志不完整：${fold.reason}` };
	const run = fold.runs.find((item) => item.runId === runId);
	if (!run) return { ok: false, reason: `日志里没有 run ${runId}（回执说 ${receiptStatus}）` };
	if (run.phase !== "settled") return { ok: false, reason: `日志里 run ${runId} 未终结（phase=${run.phase}），回执说 ${receiptStatus}` };
	if (run.status !== receiptStatus) return { ok: false, reason: `终态不一致：回执=${receiptStatus}，日志=${String(run.status)}` };
	return { ok: true };
}
