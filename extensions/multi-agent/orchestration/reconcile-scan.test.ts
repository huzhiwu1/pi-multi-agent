/**
 * 对账门接磁盘的用例。三条边界：
 * 1. **skip 路径必须豁免**（没有 receipt 就跳过），否则门接上第一天就红；
 * 2. 两边都有终态但结论不同 → 必须报出来（这是门存在的唯一理由）；
 * 3. 日志损坏 → 只给一条全局不一致，不做逐条比对（逐条比对信任不了坏日志）。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { foldJournal } from "./journal.js";
import { readNotRecorded, scanReceipts, scanUntracked } from "./reconcile-scan.js";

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

test("丢写检测：磁盘有回执但日志没有 → 必须报出来（否则丢写与没派过无从区分）", () => {
	const runsDir = mkdtempSync(join(tmpdir(), "untracked-"));
	try {
		runDirWithReceipt(runsDir, "run-lost", "done"); // 双写丢了的那条
		runDirWithReceipt(runsDir, "run-known", "done"); // 正常入日志的那条
		const fold = settledFold("run-known", "done");
		const scan = scanUntracked(runsDir, fold);
		assert.equal(scan.scanned, 2, "两条都在时间窗内");
		assert.deepEqual(scan.untracked.length, 1);
		assert.match(scan.untracked[0].name, /run-lost/);
	} finally {
		rmSync(runsDir, { recursive: true, force: true });
	}
});

test("历史 run（迁移前）不参与丢写判定，否则门会被 191+ 老记录淹没", () => {
	const runsDir = mkdtempSync(join(tmpdir(), "untracked-"));
	try {
		runDirWithReceipt(runsDir, "run-old", "done");
		const old = join(runsDir, readdirSync(runsDir)[0]);
		const past = new Date(Date.now() - 30 * 86_400_000);
		utimesSync(old, past, past);
		const scan = scanUntracked(runsDir, { status: "ok", runs: [] });
		assert.equal(scan.scanned, 0, "时间窗外的目录不算");
		assert.deepEqual(scan.untracked, []);
	} finally {
		rmSync(runsDir, { recursive: true, force: true });
	}
});

test("没有回执的目录（skip 路径）不算丢写", () => {
	const runsDir = mkdtempSync(join(tmpdir(), "untracked-"));
	try {
		mkdirSync(join(runsDir, "20260101-skipped"), { recursive: true });
		assert.deepEqual(scanUntracked(runsDir, { status: "ok", runs: [] }).untracked, []);
	} finally {
		rmSync(runsDir, { recursive: true, force: true });
	}
});

test("迁移基线：基线之前的历史回执不算丢写（修 180 条误报）", () => {
	const runsDir = mkdtempSync(join(tmpdir(), "untracked-"));
	try {
		runDirWithReceipt(runsDir, "run-legacy", "done"); // 有日志之前就存在的 run
		runDirWithReceipt(runsDir, "run-new", "done"); // 日志启用之后才有的 run（真丢了）
		const legacy = join(runsDir, readdirSync(runsDir).find((name) => name.includes("legacy")) ?? "");
		const past = new Date(Date.now() - 60_000);
		utimesSync(legacy, past, past);

		const fold = { status: "ok" as const, runs: [] };
		const baseline = Date.now() - 30_000; // 基线在 legacy 之后、new 之前
		const scan = scanUntracked(runsDir, fold, { since: baseline });
		assert.deepEqual(
			scan.untracked.map((item) => (item.name.includes("legacy") ? "legacy" : "new")),
			["new"],
			"只有基线之后的回执才参与丢写判定",
		);
	} finally {
		rmSync(runsDir, { recursive: true, force: true });
	}
});

test("lastAt 让调用方能区分「历史缺口」与「真丢写」：早于最近一次记录的不算丢写", () => {
	const runsDir = mkdtempSync(join(tmpdir(), "untracked-"));
	try {
		runDirWithReceipt(runsDir, "before", "done");
		runDirWithReceipt(runsDir, "after", "done");
		const dirBefore = join(runsDir, readdirSync(runsDir).find((name) => name.includes("before")) ?? "");
		const past = new Date(Date.now() - 60_000);
		utimesSync(dirBefore, past, past);

		const fold = foldJournal([
			{
				kind: "orchestration.dispatch",
				data: { runId: "known", kind: "settled", seq: 1, prevSeq: null, at: Date.now() - 30_000, status: "done" },
			},
		]);
		const scan = scanUntracked(runsDir, fold);
		assert.equal(scan.untracked.length, 2);
		const newest = Math.max(0, ...(fold.status === "ok" ? fold.runs.map((run) => run.lastAt) : []));
		const stale = scan.untracked
			.filter((item) => item.mtime > newest)
			.map((item) => (item.name.includes("after") ? "after" : "before"));
		assert.deepEqual(stale, ["after"], "只有晚于最近一次记录的那条才算真丢写");
	} finally {
		rmSync(runsDir, { recursive: true, force: true });
	}
});

test("已确认的缺口不再提示（只影响展示，不删日志）", () => {
	const runsDir = mkdtempSync(join(tmpdir(), "untracked-"));
	try {
		runDirWithReceipt(runsDir, "known-gap", "done");
		runDirWithReceipt(runsDir, "other-gap", "done");
		const fold = { status: "ok" as const, runs: [] };
		const names = scanUntracked(runsDir, fold).untracked.map((item) => item.name);
		const scan = scanUntracked(runsDir, fold, { acked: new Set([names[0]]) });
		assert.equal(scan.untracked.length, 1, "确认过的要从提示里去掉");
		assert.equal(scan.untracked[0].name, names[1]);
		assert.equal(existsSync(join(runsDir, names[0], "receipt.json")), true, "确认不许删任何东西");
	} finally {
		rmSync(runsDir, { recursive: true, force: true });
	}
});

test("开关关闭期间完成的 run 不算丢写（mirror 明确记过一笔）", () => {
	const runsDir = mkdtempSync(join(tmpdir(), "untracked-"));
	try {
		runDirWithReceipt(runsDir, "during-off", "done");
		writeFileSync(join(runsDir, ".orchestration-not-recorded"), "during-off\n", "utf8");
		const fold = { status: "ok" as const, runs: [] };
		assert.deepEqual(scanUntracked(runsDir, fold).untracked.length, 1, "没有清单时会被当成缺口");
		const withList = scanUntracked(runsDir, fold, { notRecorded: readNotRecorded(runsDir) });
		assert.deepEqual(withList.untracked, [], "清单里有它，就不是丢写");
	} finally {
		rmSync(runsDir, { recursive: true, force: true });
	}
});
