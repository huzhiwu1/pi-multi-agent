/**
 * steering 汇总同时被会话编排和持久回执消费。
 * 把摘要视为回执格式的一部分，回执可脱离活跃会话再次读取。
 * 已汇总的历史条目仍按原计数展开，避免重复汇总时少计。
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
	return [
		...retained,
		{
			turn: overflow[overflow.length - 1].turn,
			status: dropped ? "dropped" : "applied",
			reason: `汇总：${applied} 次生效 / ${dropped} 次丢弃${reasons.length ? `（${reasons.join("；")}）` : ""}`,
		},
	];
}

export function summarizeSteeringReceipt(entries: SteeringReceiptEntry[], pending = 0) {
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
	// Runtime counts are optional so historical summaries retain their wire shape.
	return { applied, dropped, reasons: [...reasons], ...(pending ? { deferred: pending } : {}) };
}
