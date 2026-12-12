/**
 * 从历史回执回填日志（B3 删除派生文件的前置）。
 *
 * 为什么必须有：B0 之前的 run **只有** `meta.json` / `receipt.json` 这些文件，日志里没有它们。
 * 方案的 §7.2 把"删派生文件"列为**单向门**——删掉即永久不可读，所以顺序必须是
 * 「先回填 → 抽查 → 再删」，不能反过来。
 *
 * 边界：
 * - **默认只报告**（dry-run），写盘必须显式 `apply`；
 * - 只补 `settled` 事实，不伪造 intent（当时有没有真的起进程已无法证明，编造 intent 会污染恢复判定）；
 * - 幂等：日志里已有的 run 直接跳过，重复执行不会产生第二条 settled（fold 侧"终态以第一条为准"再兜一层）。
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { OrchestrationPort } from "./port.js";

export interface BackfillCandidate {
	readonly runId: string;
	readonly status: string;
	readonly receiptPath: string;
}

export interface BackfillResult {
	readonly candidates: readonly BackfillCandidate[];
	readonly applied: number;
	readonly skipped: number;
	readonly errors: readonly string[];
}

/** 只认这些终态词：其它（如 awaiting 派生）不是终态，不该被回填成 settled。 */
const TERMINAL = new Set(["done", "blocked", "failed", "stalled", "cancelled"]);

function readReceipt(runDir: string): { status?: string } {
	try {
		return JSON.parse(readFileSync(join(runDir, "receipt.json"), "utf8")) as { status?: string };
	} catch {
		return {};
	}
}

export function findBackfillCandidates(runsDir: string, known: ReadonlySet<string>): BackfillCandidate[] {
	let entries;
	try {
		entries = readdirSync(runsDir, { withFileTypes: true });
	} catch {
		return [];
	}
	const out: BackfillCandidate[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const runDir = join(runsDir, entry.name);
		const receiptPath = join(runDir, "receipt.json");
		if (!existsSync(receiptPath)) continue; // skip 路径没有回执，无从回填
		if (known.has(entry.name)) continue; // 已经在日志里
		const status = readReceipt(runDir).status;
		if (!status || !TERMINAL.has(status)) continue; // 非终态不补
		out.push({ runId: entry.name, status, receiptPath });
	}
	return out.sort((a, b) => a.runId.localeCompare(b.runId));
}

export async function backfillFromReceipts(
	port: OrchestrationPort,
	runsDir: string,
	options: { apply?: boolean } = {},
): Promise<BackfillResult> {
	const fold = await port.journalRuns();
	if (fold.status === "log-incomplete") {
		// 日志本身坏了：先修日志，回填只会把坏状态扩大
		return { candidates: [], applied: 0, skipped: 0, errors: [`日志不完整：${fold.reason}`] };
	}
	const known = new Set(fold.runs.map((run) => run.runId));
	const candidates = findBackfillCandidates(runsDir, known);
	if (!options.apply) return { candidates, applied: 0, skipped: known.size, errors: [] };

	const errors: string[] = [];
	let applied = 0;
	for (const candidate of candidates) {
		try {
			const at = statSync(candidate.receiptPath).mtimeMs;
			await port.recordSettled({
				runId: candidate.runId,
				status: candidate.status,
				reason: `backfilled-from-receipt@${new Date(at).toISOString()}`,
				receiptRef: "receipt.json",
			});
			applied += 1;
		} catch (error) {
			errors.push(`${candidate.runId}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return { candidates, applied, skipped: known.size, errors };
}
