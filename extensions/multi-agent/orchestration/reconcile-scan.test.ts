/**
 * 对账门接磁盘的用例。三条边界：
 * 1. **skip 路径必须豁免**（没有 receipt 就跳过），否则门接上第一天就红；
 * 2. 两边都有终态但结论不同 → 必须报出来（这是门存在的唯一理由）；
 * 3. 日志损坏 → 只给一条全局不一致，不做逐条比对（逐条比对信任不了坏日志）。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { foldJournal } from "./journal.js";
import { scanReceipts } from "./reconcile-scan.js";

const settledFold = (runId: string, status: string) =>
	foldJournal([{ kind: "orchestration.dispatch", data: { runId, kind: "settled", seq: 1, prevSeq: null, at: 1, status } }]);

function runDirWithReceipt(runsDir: string, name: string, status: string) {
	const dir = join(runsDir, `20260101-${name}`);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "receipt.json"), JSON.stringify({ status }), "utf8");
}

test("一致 → 无 mismatch；无 receipt（skip 路径）→ skipped 而不是报错", () => {
	const runsDir = mkdtempSync(join(tmpdir(), "recon-"));
	try {
		runDirWithReceipt(runsDir, "run-1", "done");
		const fold = foldJournal([
			{ kind: "orchestration.dispatch", data: { runId: "run-1", kind: "settled", seq: 1, prevSeq: null, at: 1, status: "done" } },
			{ kind: "orchestration.dispatch", data: { runId: "run-2", kind: "settled", seq: 1, prevSeq: null, at: 1, status: "blocked" } },
		]);
		const scan = scanReceipts(runsDir, fold);
		assert.equal(scan.checked, 1, "只有两边都有终态的那条参与比对");
		assert.equal(scan.skipped, 1, "skip 路径（无回执）必须豁免");
		assert.deepEqual(scan.mismatches, []);
	} finally {
		rmSync(runsDir, { recursive: true, force: true });
	}
});

test("终态不一致 → 报出 runId 与原因（门的唯一价值）", () => {
	const runsDir = mkdtempSync(join(tmpdir(), "recon-"));
	try {
		runDirWithReceipt(runsDir, "run-3", "done");
		const scan = scanReceipts(runsDir, settledFold("run-3", "failed"));
		assert.equal(scan.mismatches.length, 1);
		assert.equal(scan.mismatches[0].runId, "run-3");
		assert.match(scan.mismatches[0].reason, /终态不一致/);
	} finally {
		rmSync(runsDir, { recursive: true, force: true });
	}
});

test("日志损坏 → 一条全局不一致，不做逐条比对", () => {
	const scan = scanReceipts(tmpdir(), foldJournal([{ kind: "orchestration.dispatch", data: { runId: "", kind: "intent" } }]));
	assert.equal(scan.checked, 0);
	assert.equal(scan.mismatches[0].runId, "*");
});
