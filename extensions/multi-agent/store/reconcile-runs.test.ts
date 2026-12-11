import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reconcileUnclosedRuns } from "./reconcile-runs.js";

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "reconcile-"));
	const run = (name: string, heartbeat: object | undefined) => {
		const runDir = join(dir, name);
		mkdirSync(runDir, { recursive: true });
		writeFileSync(join(runDir, "progress.log"), "[x] did something\n");
		if (heartbeat) writeFileSync(join(runDir, "heartbeat.json"), JSON.stringify(heartbeat));
		return runDir;
	};
	return { dir, run, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("写回执的进程已死且心跳陈旧 → 补一条未结账回执", () => {
	const f = fixture();
	try {
		const runDir = f.run("run-dead", { phase: "finalizing", at: 1_000_000, pid: 999_999_999 });
		const result = reconcileUnclosedRuns({ runsDir: f.dir, olderThanMs: 60_000, now: 2_000_000 });
		assert.deepEqual(
			result.closed.map((c) => c.runId),
			["run-dead"],
		);
		const receipt = JSON.parse(readFileSync(join(runDir, "receipt.json"), "utf8"));
		assert.equal(receipt.status, "failed");
		assert.match(receipt.reason ?? "", /未结账/);
	} finally {
		f.done();
	}
});

test("心跳还新鲜 → 不碰（可能正在写）", () => {
	const f = fixture();
	try {
		const runDir = f.run("run-fresh", { phase: "tool", at: 1_000_000, pid: 999_999_999 });
		const result = reconcileUnclosedRuns({ runsDir: f.dir, olderThanMs: 60_000, now: 1_030_000 });
		assert.deepEqual(result.closed, []);
		assert.throws(() => readFileSync(join(runDir, "receipt.json")));
	} finally {
		f.done();
	}
});

test("pid 还活着 → 不碰；已有回执 → 幂等跳过", () => {
	const f = fixture();
	try {
		const alive = f.run("run-alive", { phase: "tool", at: 1_000_000, pid: process.pid });
		const done = f.run("run-done", { phase: "ended", at: 1_000_000, pid: 999_999_999 });
		writeFileSync(join(done, "receipt.json"), JSON.stringify({ schemaVersion: 2, status: "done" }));
		const result = reconcileUnclosedRuns({ runsDir: f.dir, olderThanMs: 0, now: 2_000_000 });
		assert.deepEqual(result.closed, []);
		assert.throws(() => readFileSync(join(alive, "receipt.json")));
	} finally {
		f.done();
	}
});

test("退出路径立刻结账：调用与结果必须成对（tool_call ↔ tool_result）", async () => {
	const { closeInterruptedRuns } = await import("./reconcile-runs.js");
	const f = fixture();
	try {
		const runDir = f.run("run-exiting", { phase: "tool", at: Date.now(), pid: process.pid });
		const closed = closeInterruptedRuns([runDir]);
		assert.equal(closed, 1);
		const receipt = JSON.parse(readFileSync(join(runDir, "receipt.json"), "utf8"));
		assert.equal(receipt.status, "failed");
		assert.match(receipt.reason ?? "", /Pi 退出时中止/);
		// 幂等：已有回执不再写第二份
		assert.equal(closeInterruptedRuns([runDir]), 0);
	} finally {
		f.done();
	}
});

/**
 * 对账口径（ARCHITECTURE-V4 §3.5）：产物里已有结论时，回执要照它记——
 * 不能把"完成了但没来得及写回执"的 run 一律改写成 failed。
 */
test("readReportStatus：读得到合法 status；读不到/非法返回 undefined", async (t) => {
	const { readReportStatus } = await import("./reconcile-runs.js");
	const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const dir = mkdtempSync(join(tmpdir(), "rr-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	assert.equal(readReportStatus(dir), undefined, "没有 report.json");
	writeFileSync(join(dir, "report.json"), JSON.stringify({ status: "completed" }));
	assert.equal(readReportStatus(dir), "completed");
	writeFileSync(join(dir, "report.json"), JSON.stringify({ status: "weird" }));
	assert.equal(readReportStatus(dir), undefined, "非法 status 不能当真");
	writeFileSync(join(dir, "report.json"), "{ broken");
	assert.equal(readReportStatus(dir), undefined, "坏 JSON 不抛");
});

test("partial / blocked 报告必须能写出回执（否则 run 永远没有终态）", async (t) => {
	const { reconcileUnclosedRuns } = await import("./reconcile-runs.js");
	const { mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const runsDir = mkdtempSync(join(tmpdir(), "rr-status-"));
	t.after(() => rmSync(runsDir, { recursive: true, force: true }));

	for (const [name, status] of [
		["run-partial", "partial"],
		["run-blocked", "blocked"],
		["run-done", "completed"],
	] as const) {
		const dir = join(runsDir, name);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "heartbeat.json"), JSON.stringify({ phase: "finalizing", at: Date.now() - 3600_000, pid: 999999 }));
		writeFileSync(join(dir, "report.json"), JSON.stringify({ status, summary: "x" }));
	}
	reconcileUnclosedRuns({ runsDir, olderThanMs: 60_000 });
	for (const name of ["run-partial", "run-blocked", "run-done"]) {
		const receipt = JSON.parse(readFileSync(join(runsDir, name, "receipt.json"), "utf8"));
		assert.ok(receipt?.status, `${name} 必须写出回执（当前 ${JSON.stringify(receipt)}）`);
	}
	// 评审 P1：对账是"进程死了补账"，没跑过验证 → **任何**报告都不能被记成 done。
	for (const name of ["run-partial", "run-blocked", "run-done"]) {
		const receipt = JSON.parse(readFileSync(join(runsDir, name, "receipt.json"), "utf8"));
		assert.equal(receipt.status, "blocked", `${name}：自报 completed 也不能算 done（未验收）`);
	}
});
