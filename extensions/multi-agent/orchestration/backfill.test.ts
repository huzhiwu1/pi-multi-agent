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
import { backfillFromReceipts, findBackfillCandidates } from "./backfill.js";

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

test("无回执的 run 必须被报出来（不能零痕迹消失）", async () => {
	const runsDir = mkdtempSync(join(tmpdir(), "backfill-"));
	try {
		runWithReceipt(runsDir, "has-receipt", { status: "done" });
		mkdirSync(join(runsDir, "crashed-no-receipt"), { recursive: true });
		const { findOrphans } = await import("./backfill.js");
		assert.deepEqual(findOrphans(runsDir, new Set()), ["crashed-no-receipt"], "跑一半崩掉的 run 无从回填，但必须报出来让人决定");
	} finally {
		rmSync(runsDir, { recursive: true, force: true });
	}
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
		// 内容忠实性（评审：只数数量等于没测"回填算得对不对"）
		const runs = after.status === "ok" ? after.runs : [];
		assert.equal(runs.find((run) => run.runId === "legacy-2")?.status, "failed", "failed 不许被回填成 done");
		assert.equal(runs.find((run) => run.runId === "legacy-1")?.status, "done");
		assert.match(String(runs.find((run) => run.runId === "legacy-2")?.reason), /backfilled-from-receipt/);

		const again = await backfillFromReceipts(port, runsDir, { apply: true });
		assert.equal(again.applied, 0, "幂等：已回填的不再补");
		await port.close();
	} finally {
		rmSync(runsDir, { recursive: true, force: true });
		rmSync(storageRoot, { recursive: true, force: true });
	}
});

test("日志不完整时拒绝回填（先修日志，别扩大坏状态）", async () => {
	const runsDir = mkdtempSync(join(tmpdir(), "backfill-runs-"));
	try {
		runWithReceipt(runsDir, "legacy", { status: "done" });
		// 用假端口给出"日志损坏"的读结果：这条守的是**前置判断**，不是存储实现
		const port = {
			async journalRuns() {
				return { status: "log-incomplete" as const, reason: "gap at #2" };
			},
			async recordSettled() {
				throw new Error("不许写");
			},
		} as unknown as Parameters<typeof backfillFromReceipts>[0];
		const result = await backfillFromReceipts(port, runsDir, { apply: true });
		assert.equal(result.applied, 0, "日志坏了不许写");
		assert.match(String(result.errors[0]), /日志不完整/, "必须说明是日志的问题");
	} finally {
		rmSync(runsDir, { recursive: true, force: true });
	}
});
