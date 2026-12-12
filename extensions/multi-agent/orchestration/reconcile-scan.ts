/**
 * 把对账门接到真实磁盘上（评审：「reconcileReceipt 生产零调用 = 门是死代码」）。
 *
 * 为什么单独一个文件：`mirror.ts` 只做纯函数；这里要读 run 目录里的 `receipt.json`，
 * 属于「磁盘 → 契约」的边界，混在一起会让纯函数也带上 I/O。
 *
 * 边界：只读；不修任何东西（对账发现问题只报告，修是人的事）。
 * 豁免：skip 路径（`recordSkippedReceipt`）与 awaiting 不写回执，这里按"无 receipt"直接跳过——
 * 否则门接上第一天就红（评审明确点过）。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { FoldResult } from "./journal.js";
import { reconcileReceipt, type Reconciliation } from "./mirror.js";

export interface Mismatch {
	readonly runId: string;
	readonly reason: string;
}

export interface ReconcileScan {
	readonly checked: number;
	readonly skipped: number;
	readonly mismatches: readonly Mismatch[];
}

const RECEIPT_STATUS = new Set(["done", "blocked", "failed", "stalled", "cancelled"]);

function readReceiptStatus(runsDir: string, runId: string): string | undefined {
	let entries;
	try {
		entries = readdirSync(runsDir, { withFileTypes: true });
	} catch {
		return undefined;
	}
	const dir = entries.find((entry) => entry.isDirectory() && entry.name.includes(runId));
	if (!dir) return undefined;
	const path = join(runsDir, dir.name, "receipt.json");
	if (!existsSync(path)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as { status?: unknown };
		return typeof parsed.status === "string" ? parsed.status : undefined;
	} catch {
		return undefined;
	}
}

/** 逐条比对日志里的终态与磁盘回执。只统计"两边都有终态"的 run。 */
export function scanReceipts(runsDir: string, fold: FoldResult): ReconcileScan {
	if (fold.status === "log-incomplete") {
		return { checked: 0, skipped: 0, mismatches: [{ runId: "*", reason: `日志不完整：${fold.reason}` }] };
	}
	let checked = 0;
	let skipped = 0;
	const mismatches: Mismatch[] = [];
	for (const run of fold.runs) {
		if (run.phase !== "settled" || typeof run.status !== "string") {
			skipped += 1; // awaiting / 未终结：非终态，不参与对账
			continue;
		}
		const receiptStatus = readReceiptStatus(runsDir, run.runId);
		if (receiptStatus === undefined || !RECEIPT_STATUS.has(receiptStatus)) {
			skipped += 1; // skip 路径没有回执；不豁免会把门变噪音
			continue;
		}
		checked += 1;
		const result: Reconciliation = reconcileReceipt(receiptStatus, fold, run.runId);
		if (!result.ok) mismatches.push({ runId: run.runId, reason: result.reason });
	}
	return { checked, skipped, mismatches };
}
