/**
 * 派发生命周期的日志层（B1a）。
 *
 * 为什么用 entry 而不是新任务类型：一次真实派发的相位推进由**既有编排**决定（它知道什么时候
 * 真的起了进程、什么时候真拿到回执）。若把它硬塞进上游 task 的相位机，就得再实现一套
 * "外部驱动"的等待语义——那正是评审警告的"两套状态各说各话"。
 * 这里只做一件事：**把 intent 与 settled 两条事实追加进日志，再 fold 回来**。
 *
 * 边界：本模块不碰存储路径、不发送、不起进程；追加与读取由 port 负责（它持有 storage/conversation）。
 * 契约：每条 `orchestration.dispatch` 的 data 里带 `{seq, prevSeq}` 信封，复用 seq.ts 的链校验；
 * 链坏即 `log-incomplete`，调用方必须按 §5.14 禁止重派。
 */
import { defineEntry } from "@earendil-works/pi-durable";
import { checkSeqChain, type SeqEnvelope } from "./seq.js";

/** 必须是 JSON 对象（上游 `defineEntry<D>` 要求 `D extends JsonValue`），所以用 type 而不是 interface。 */
export type DispatchPayload = {
	readonly runId: string;
	readonly kind: "intent" | "settled";
	readonly seq: number;
	readonly prevSeq: number | null;
	readonly at: number;
	readonly agent?: string;
	readonly briefRef?: string;
	/** settled 才有：与 receipt 的终态词表一致 */
	readonly status?: string;
	readonly reason?: string;
};

export const DispatchEntry = defineEntry<DispatchPayload>("orchestration.dispatch");

export interface JournalRun {
	readonly runId: string;
	readonly phase: "launched" | "settled";
	readonly agent?: string;
	readonly briefRef?: string;
	readonly status?: string;
	readonly reason?: string;
	readonly intents: number;
	readonly settlings: number;
}

export interface FoldResult {
	readonly runs: readonly JournalRun[];
	/** 非空 = 日志不完整（seq 链坏），调用方必须禁止重派。 */
	readonly logIncomplete?: string;
}

const isPayload = (value: unknown): value is DispatchPayload => {
	if (value === null || typeof value !== "object") return false;
	const data = value as Partial<DispatchPayload>;
	return typeof data.runId === "string" && (data.kind === "intent" || data.kind === "settled") && typeof data.seq === "number";
};

/**
 * 把条目折成每个 run 的当前状态。
 *
 * 规则（与 §5.6 对齐）：intent → launched；settled → settled（终态）。**重复 settled 不算错**
 * （上报一次即可），但两个不同终态算异常：以第一条为准并在 reason 里标出来——
 * 终态一旦写下就不该被改写，这与"日志只追加"的原则一致。
 */
export function foldJournal(entries: readonly { readonly data?: unknown }[]): FoldResult {
	const payloads: DispatchPayload[] = [];
	for (const entry of entries) if (isPayload(entry.data)) payloads.push(entry.data);
	const chain = checkSeqChain(payloads.map((p): SeqEnvelope => ({ seq: p.seq, prevSeq: p.prevSeq })));
	if (chain.status !== "ok") {
		return { runs: [], logIncomplete: `${chain.failure.reason} at #${chain.failure.at}: ${chain.failure.detail}` };
	}
	const runs = new Map<string, JournalRun>();
	for (const payload of payloads) {
		const previous = runs.get(payload.runId);
		if (payload.kind === "intent") {
			runs.set(payload.runId, {
				runId: payload.runId,
				phase: previous?.phase === "settled" ? "settled" : "launched",
				agent: previous?.agent ?? payload.agent,
				briefRef: previous?.briefRef ?? payload.briefRef,
				status: previous?.status,
				reason: previous?.reason,
				intents: (previous?.intents ?? 0) + 1,
				settlings: previous?.settlings ?? 0,
			});
			continue;
		}
		const conflict = previous?.status !== undefined && previous.status !== payload.status;
		runs.set(payload.runId, {
			runId: payload.runId,
			phase: "settled",
			agent: previous?.agent,
			briefRef: previous?.briefRef,
			status: previous?.status ?? payload.status,
			reason: conflict ? `${previous?.reason ?? ""} (later settled as ${payload.status}, ignored)`.trim() : payload.reason,
			intents: previous?.intents ?? 0,
			settlings: (previous?.settlings ?? 0) + 1,
		});
	}
	return { runs: [...runs.values()] };
}
