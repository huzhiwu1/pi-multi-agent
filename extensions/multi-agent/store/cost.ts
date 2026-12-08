import type { RunResult } from "../core/types.js";

export interface CostVector {
	tokens: RunResult["usage"];
	credits: number;
	attempts: number;
}
const empty = (): CostVector => ({ tokens: { input: 0, cached: 0, output: 0, reasoning: 0 }, credits: 0, attempts: 0 });
/** Provider units stay separate; cached/reasoning tokens are subsets, not extra billable totals. */
export function createCostLedger() {
	const receipts = new Map<string, { runId: string; cost: CostVector }>();
	const total = (runId?: string): CostVector => {
		const sum = empty();
		for (const receipt of receipts.values()) {
			if (runId !== undefined && receipt.runId !== runId) continue;
			for (const key of ["input", "cached", "output", "reasoning"] as const) sum.tokens[key] += receipt.cost.tokens[key];
			sum.credits += receipt.cost.credits;
			sum.attempts += receipt.cost.attempts;
		}
		return sum;
	};
	return {
		settle(attemptId: string, runId: string, result: Pick<RunResult, "usage" | "credits">): boolean {
			if (receipts.has(attemptId)) return false;
			receipts.set(attemptId, { runId, cost: { tokens: { ...result.usage }, credits: result.credits ?? 0, attempts: 1 } });
			return true;
		},
		total,
	};
}
export type CostLedger = ReturnType<typeof createCostLedger>;
