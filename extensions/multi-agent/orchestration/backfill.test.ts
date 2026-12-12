/**
 * 回填的三条硬规矩：
 * 1. **默认不写**（dry-run）——单向门的东西不能靠"我记得加了 --apply"；
 * 2. **幂等**——重复执行不会补出第二条 settled；
 * 3. 只补终态，skip 路径（无回执）与非终态一概不碰。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { findBackfillCandidates } from "./backfill.js";
import { foldJournal } from "./journal.js";

function runWithReceipt(root: string, name: string, body: Record<string, unknown> | string) {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "receipt.json"), typeof body === "string" ? body : JSON.stringify(body), "utf8");
	return dir;
}

test("候选：只挑有回执、终态、且不在日志里的 run", () => {
	const runsDir = mkdtempSync(join(tmpdir(), "backfill-"));
	try {
		runWithReceipt(runsDir, "r-done", { status: "done" });
		runWithReceipt(runsDir, "r-awaiting", { status: "awaiting" }); // 非终态：不补
		runWithReceipt(runsDir, "r-known", { status: "done" }); // 已在日志
		runWithReceipt(runsDir, "r-broken", "not json"); // 坏回执
		mkdirSync(join(runsDir, "r-noreceipt"), { recursive: true }); // skip 路径
		const candidates = findBackfillCandidates(runsDir, new Set(["r-known"]));
		assert.deepEqual(
			candidates.map((c) => c.runId),
			["r-done"],
		);
	} finally {
		rmSync(runsDir, { recursive: true, force: true });
	}
});

test("fold 侧配合：同一 run 回填两次也不会改写终态（幂等的最后一道）", () => {
	const entries = [
		{ kind: "orchestration.dispatch", data: { runId: "r1", kind: "settled", seq: 1, prevSeq: null, at: 1, status: "done" } },
		{ kind: "orchestration.dispatch", data: { runId: "r1", kind: "settled", seq: 2, prevSeq: 1, at: 2, status: "failed" } },
	];
	const folded = foldJournal(entries);
	assert.equal(folded.status, "ok");
	assert.equal(folded.status === "ok" ? folded.runs[0].status : "", "done", "保留第一条，不被回填改写");
	assert.match(String(folded.status === "ok" ? folded.runs[0].anomaly : ""), /later settled as failed/);
});

test("端到端：dry-run 不写；apply 后真写进日志；再跑一次不重复", async () => {
	const runsDir = mkdtempSync(join(tmpdir(), "backfill-runs-"));
	const storageRoot = mkdtempSync(join(tmpdir(), "backfill-store-"));
	const { createOrchestrationPort } = await import("./port.js");
	const { backfillFromReceipts } = await import("./backfill.js");
	const port = createOrchestrationPort();
	try {
		runWithReceipt(runsDir, "legacy-1", { status: "done" });
		runWithReceipt(runsDir, "legacy-2", { status: "failed" });
		await port.open({ storageRoot });
		// 先放一条真实记录，让日志"被用过"（否则恢复会走迁移前的老路径）
		await port.recordSettled({ runId: "current", status: "done" });

		const dry = await backfillFromReceipts(port, runsDir);
		assert.equal(dry.candidates.length, 2);
		assert.equal(dry.applied, 0, "默认必须只报告");
		const before = await port.journalRuns();
		assert.equal(before.status === "ok" ? before.runs.length : -1, 1, "dry-run 不许改日志");

		const applied = await backfillFromReceipts(port, runsDir, { apply: true });
		assert.equal(applied.applied, 2);
		const after = await port.journalRuns();
		assert.equal(after.status === "ok" ? after.runs.length : 0, 3, "三条都应进日志");

		const again = await backfillFromReceipts(port, runsDir, { apply: true });
		assert.equal(again.applied, 0, "幂等：已回填的不再补");
		await port.close();
	} finally {
		rmSync(runsDir, { recursive: true, force: true });
		rmSync(storageRoot, { recursive: true, force: true });
	}
});
