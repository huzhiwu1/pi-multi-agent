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
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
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

export function readReceiptStatus(runsDir: string, runId: string): string | undefined {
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

export interface UntrackedScan {
	readonly untracked: readonly { readonly name: string; readonly mtime: number }[];
	readonly scanned: number;
}

/**
 * 「磁盘上有回执，但日志里没有这个 run」——双写丢写的唯一可查证据（评审的 §2/§3 洞）。
 *
 * 为什么必须单独查：recover() 只能遍历"日志里有的 run"，丢写的那条根本不会出现在它的输入里。
 * 于是"丢了一条"与"从没派过"在恢复视角完全一样——恰恰是 §5.14 最怕的那种沉默。
 *
 * 为什么带时间窗：迁移前有 191+ 个历史 run 根本没有日志，全量扫会把门变成噪音。
 * 默认只看最近 `days` 天（与保留期一致），更老的视为"历史"，不参与判定。
 */
export function scanUntracked(
	runsDir: string,
	fold: FoldResult,
	options: { days?: number; now?: number; since?: number; acked?: ReadonlySet<string>; notRecorded?: ReadonlySet<string> } = {},
): UntrackedScan {
	if (fold.status === "log-incomplete") return { untracked: [], scanned: 0 };
	const known = new Set(fold.runs.map((run) => run.runId));
	const now = options.now ?? Date.now();
	// 下界取"迁移基线"与"保留期窗"的更晚者：基线之前的回执是历史 run，不是丢写
	const cutoff = Math.max(options.since ?? 0, now - (options.days ?? 7) * 86_400_000);
	let entries;
	try {
		entries = readdirSync(runsDir, { withFileTypes: true });
	} catch {
		return { untracked: [], scanned: 0 };
	}
	let scanned = 0;
	const untracked: { name: string; mtime: number }[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const dir = join(runsDir, entry.name);
		if (!existsSync(join(dir, "receipt.json"))) continue;
		let mtime: number;
		try {
			mtime = statSync(dir).mtimeMs;
		} catch {
			continue;
		}
		if (mtime < cutoff) continue; // 历史 run（迁移前）：没有日志是正常的
		scanned += 1;
		// run 目录名形如 <时间戳>-<slug>-<hash>，只要日志里有任何 runId 被目录名包含就算已跟踪
		if ([...known].some((runId) => entry.name.includes(runId))) continue;
		// 已确认的历史缺口不再提示（只影响展示，不删日志、不伪造事实）
		if (options.acked?.has(entry.name)) continue;
		// 开关关着时完成的 run：明确知道"当时没在记录"，不是丢写
		// 目录名形如 <时间戳>-<slug>-<hash>，清单里存的是 runId：用包含匹配（与 known 同口径）
		if (options.notRecorded && [...options.notRecorded].some((runId) => entry.name.includes(runId))) continue;
		untracked.push({ name: entry.name, mtime });
	}
	return { untracked, scanned };
}

/** 读"开关关闭期间完成"的 runId 清单（mirror 写的 sidecar；坏文件当空）。 */
export function readNotRecorded(runsDir: string): Set<string> {
	try {
		return new Set(
			readFileSync(join(runsDir, ".orchestration-not-recorded"), "utf8")
				.split("\n")
				.map((line) => line.trim())
				.filter(Boolean),
		);
	} catch {
		return new Set();
	}
}
