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
