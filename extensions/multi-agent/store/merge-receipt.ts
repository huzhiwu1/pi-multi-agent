/**
 * Owns the verified merge and memory receipt files used by metrics and memory.
 * Git facts are supplied by the caller because the store only assembles and persists evidence.
 * Unusable historical receipts remain absent so they cannot count as verified changes.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicJson } from "../core/sys.js";
import type { MergeReceipt } from "../core/types.js";

/** A receipt is evidence of a verified apply, never inferred from runner success. */
export function readMergeReceipt(runDir: string): MergeReceipt | undefined {
	try {
		const r = JSON.parse(readFileSync(join(runDir, "merge.json"), "utf8"));
		if (
			r?.schemaVersion === 1 &&
			r.runId === runDir.split(/[\\/]/).pop() &&
			typeof r.patchHash === "string" &&
			/^[a-f0-9]{64}$/.test(r.patchHash) &&
			typeof r.verifyCommand === "string" &&
			r.verifyCommand.trim() &&
			r.verifyExitCode === 0 &&
			typeof r.mergedAt === "string" &&
			Number.isFinite(Date.parse(r.mergedAt)) &&
			typeof r.baseCommit === "string" &&
			/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(r.baseCommit) &&
			Array.isArray(r.files) &&
			r.files.length &&
			r.files.every((f: unknown) => typeof f === "string" && f.length > 0) &&
			new Set(r.files).size === r.files.length
		)
			return r as MergeReceipt;
	} catch {}
	return undefined;
}

/** Capture patch identity and affected paths before apply/worktree removal. Does not write. */
export function prepareMergeReceipt(
	runDir: string,
	patch: string,
	verifyCommand: string,
	verifyExitCode: number | null,
	readPatchFacts: () => { baseCommit: string; files: string[] },
): MergeReceipt {
	if (!verifyCommand.trim() || verifyExitCode !== 0) throw new Error("merge receipt requires successful verification");
	const { baseCommit, files } = readPatchFacts();
	return {
		schemaVersion: 1,
		runId: runDir.split(/[\\/]/).pop()!,
		patchHash: createHash("sha256").update(readFileSync(patch)).digest("hex"),
		verifyCommand,
		verifyExitCode: 0,
		mergedAt: new Date().toISOString(),
		baseCommit,
		files,
	};
}

export function writeMergeReceipt(runDir: string, receipt: MergeReceipt): void {
	// One denominator entry per run; repeated merges retain the first verified receipt.
	if (!readMergeReceipt(runDir)) atomicJson(join(runDir, "merge.json"), { ...receipt, mergedAt: new Date().toISOString() });
}

export type MemoryReceiptFile = "memory.json" | "memory-merge.json";

/**
 * 回执双写：run 目录（可追溯 + 人工 cat）与记忆自有目录（抗 run 清理）。
 * run 目录受 KEEP_RUNS/KEEP_DAYS 裁剪，若只存 run 目录，记忆会在第 7 天/第 21 次 run 后集体失效。
 */
export function archiveMemoryReceipt(memoryDir: string, runId: string, file: MemoryReceiptFile, value: unknown) {
	const dir = join(memoryDir, "sources");
	mkdirSync(dir, { recursive: true });
	atomicJson(join(dir, `${runId}-${file}`), value);
}
export function readArchivedMemoryReceipt(memoryDir: string, runId: string, file: MemoryReceiptFile): unknown {
	try {
		return JSON.parse(readFileSync(join(memoryDir, "sources", `${runId}-${file}`), "utf8"));
	} catch {
		return undefined;
	}
}
// 归档优先（run 目录可能已被 prune）；都没有才算缺失。
export function memoryReceipt(memoryDir: string, runDir: string, runId: string, file: MemoryReceiptFile): unknown {
	const archived = readArchivedMemoryReceipt(memoryDir, runId, file);
	if (archived !== undefined) return archived;
	return readMemoryReceipt(runDir, file);
}

export function writeMemoryReceipt(runDir: string, file: MemoryReceiptFile, receipt: unknown): void {
	atomicJson(join(runDir, file), receipt);
}
export function readMemoryReceipt(runDir: string, file: "memory.json" | "memory-merge.json"): unknown {
	try {
		return JSON.parse(readFileSync(join(runDir, file), "utf8"));
	} catch {
		return undefined;
	}
}
