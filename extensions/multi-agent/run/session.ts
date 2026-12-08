/**
 * Session 的 steering 机制（SPEC-002）——**turn 边界接力**，不是往运行中的进程里插话。
 *
 * 事实：`codex exec` 是非交互进程，prompt 从 stdin 一次读完就关闭；
 * 运行中再写 stdin 不会被读到。所以"steer"落地为：
 *   1) 本轮运行期间，消息进队列（可在内存/磁盘）
 *   2) 本轮结束，若队列有待送达消息 → 组下一轮 prompt（固定头 + 增量）
 *   3) 下一轮用 `resume <threadId>` 继续，上下文不丢
 *   4) 每条消息必须落一个结论：applied（带 deliveredAtTurn）或 dropped（带原因）
 *
 * 这里是纯函数与队列，不 spawn 进程；进程编排在 run/session-loop（M3.1）。
 */
export type SteeringOutcome = "applied" | "dropped";

export interface SteeringReceiptEntry {
	turn: number;
	status: SteeringOutcome;
	reason?: string;
}

const MAX_STEERING_RECEIPT_ENTRIES = 50;
const steeringSummaryPattern = /^汇总：([0-9]+) 次生效 \/ ([0-9]+) 次丢弃(?:（(.+)）)?$/;

/** A summary occupies the last slot so the wire shape stays compatible with individual entries. */
export function compactSteeringReceipt(entries: SteeringReceiptEntry[]): SteeringReceiptEntry[] {
	if (entries.length <= MAX_STEERING_RECEIPT_ENTRIES) return entries;
	const retained = entries.slice(0, MAX_STEERING_RECEIPT_ENTRIES - 1);
	const overflow = entries.slice(retained.length);
	const { applied, dropped, reasons } = summarizeSteeringReceipt(overflow);
	return [...retained, {
		turn: overflow[overflow.length - 1].turn,
		status: dropped ? "dropped" : "applied",
		reason: `汇总：${applied} 次生效 / ${dropped} 次丢弃${reasons.length ? `（${reasons.join("；")}）` : ""}`,
	}];
}

export function summarizeSteeringReceipt(entries: SteeringReceiptEntry[]) {
	let applied = 0;
	let dropped = 0;
	const reasons = new Set<string>();
	for (const entry of entries) {
		const summary = entry.reason?.match(steeringSummaryPattern);
		if (summary) {
			applied += Number(summary[1]);
			dropped += Number(summary[2]);
			if (summary[3]) for (const reason of summary[3].split("；")) reasons.add(reason);
		} else {
			if (entry.status === "applied") applied++;
			else {
				dropped++;
				if (entry.reason) reasons.add(entry.reason);
			}
		}
	}
	return { applied, dropped, reasons: [...reasons] };
}

export interface SteeringMessage {
	ts: string;
	source: "user" | "system";
	text: string;
	applyAt: "now" | "next-turn";
	deliveredAtTurn?: number;
	outcome?: SteeringOutcome;
	droppedReason?: string;
}

export interface SteeringQueue {
	push(text: string, opts?: { source?: "user" | "system"; applyAt?: "now" | "next-turn" }): SteeringMessage;
	/** 取走「尚未送达」的消息（不移除，等 markDelivered 决定结局） */
	drainUndelivered(): SteeringMessage[];
	/** 给一批消息落结局；sessionFinished=true 时未送达的标 dropped */
	markDelivered(batch: SteeringMessage[], turn: number, sessionFinished?: boolean): void;
	pending(): number;
	all(): SteeringMessage[];
	receiptEntries(): SteeringReceiptEntry[];
}

export function createSteeringQueue(now: () => string = () => new Date().toISOString()): SteeringQueue {
	const items: SteeringMessage[] = [];
	// Record disposition by message identity because drain returns the same pending objects.
	const dispositions = new Map<SteeringMessage, SteeringReceiptEntry>();
	return {
		push(text, opts = {}) {
			const msg: SteeringMessage = {
				ts: now(),
				source: opts.source ?? "user",
				text: text.trim(),
				applyAt: opts.applyAt ?? "next-turn",
			};
			items.push(msg);
			return msg;
		},
		drainUndelivered() {
			return items.filter((m) => !m.outcome);
		},
		markDelivered(batch, turn, sessionFinished = false) {
			for (const m of batch) {
				if (m.outcome) continue;
				if (sessionFinished) {
					m.outcome = "dropped";
					m.droppedReason = "session finished before delivery";
				} else {
					m.outcome = "applied";
					m.deliveredAtTurn = turn;
				}
				dispositions.set(m, { turn, status: m.outcome, ...(m.droppedReason ? { reason: m.droppedReason } : {}) });
			}
		},
		pending: () => items.filter((m) => !m.outcome).length,
		all: () => items.slice(),
		// Pending messages have no truthful outcome until the caller closes the turn.
		receiptEntries: () => items.flatMap((message) => {
			const entry = dispositions.get(message);
			return entry ? [{ ...entry }] : [];
		}),
	};
}

export interface TurnPromptInput {
	task: string;
	turn: number;
	deltas: SteeringMessage[];
	/** 仍未完成的目标（由上一轮的结束状态推出） */
	remaining?: string[];
	/** 每轮都会变的事实（时间、进度）——只允许放这一段，避免破坏缓存前缀 */
	runtimeFacts?: string;
}

/**
 * 组下一轮的 prompt：**小、只含增量**。
 * 固定头（"继续上一轮"）字节稳定；变化的内容全部在后面的段落里。
 */
export function compileTurnPrompt(input: TurnPromptInput): string {
	const lines: string[] = ["继续上一轮，不要重述已完成的部分。"];
	const deltas = input.deltas.filter((m) => m.text);
	if (deltas.length) {
		lines.push("", "## 期间新增的指令（按顺序执行）");
		deltas.forEach((m, i) => lines.push(`${i + 1}. ${m.text}`));
	}
	if (input.remaining?.length) {
		lines.push("", "## 仍未完成");
		input.remaining.forEach((r) => lines.push(`- ${r}`));
	}
	if (input.runtimeFacts) {
		lines.push("", "## 本轮运行时事实", input.runtimeFacts);
	}
	return `${lines.join("\n")}\n`;
}

/** 是否还需要再来一轮：队列里有未送达消息，或目标没做完 */
export function needsAnotherTurn(opts: { pending: number; remaining?: string[]; maxTurns: number; turn: number }): boolean {
	if (opts.turn >= opts.maxTurns) return false;
	return opts.pending > 0 || (opts.remaining?.length ?? 0) > 0;
}