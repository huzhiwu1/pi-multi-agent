/**
 * 把 bridge-events 里的 steer 事实聚合成回执摘要，不负责读取或写入磁盘。
 * 判据只比较投递时的工具计数与最终计数，因此 applied 仅表示之后出现了可见工具活动，
 * 不表示外部 agent 按指示方向行动。事件读取与坏行处理由回执存储层负责。
 */
import type { SteerEffectSummary } from "./types.js";

export interface SteerObservation {
	eventId: string;
	payload: { tools?: number };
}

export function classifySteerEffect(steers: readonly SteerObservation[], finalTools: number): SteerEffectSummary {
	const uniqueSteers = new Map<string, SteerObservation>();
	// 同一事件因重放或重复读取出现时只取第一次；不同 eventId 的相同文本仍是两次真实插话。
	for (const steer of steers) if (!uniqueSteers.has(steer.eventId)) uniqueSteers.set(steer.eventId, steer);
	const summary: SteerEffectSummary = { total: uniqueSteers.size, applied: 0, noVisibleEffect: 0, unknown: 0 };
	for (const steer of uniqueSteers.values()) {
		const baseline = steer.payload.tools;
		// 计数倒退说明跨 attempt 或基线不可比，不能靠相等/增长分支猜一个结论。
		if (baseline === undefined || finalTools < baseline) summary.unknown++;
		else if (finalTools > baseline) summary.applied++;
		else summary.noVisibleEffect++;
	}
	return summary;
}
