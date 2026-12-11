import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beat, readHeartbeat } from "./heartbeat.js";

test("heartbeat atomically records each run phase and optional detail", (context) => {
	const runDir = mkdtempSync(join(tmpdir(), "run-heartbeat-"));
	context.after(() => rmSync(runDir, { recursive: true, force: true }));
	const phases = ["spawn", "thinking", "tool", "finalizing", "ended"] as const;
	for (const phase of phases) {
		beat(runDir, phase, `phase ${phase}`);
		assert.deepEqual(readHeartbeat(runDir)?.phase, phase);
	}
	assert.equal(readHeartbeat(runDir)?.pid, process.pid);
	assert.equal(readHeartbeat(runDir)?.detail, "phase ended");
});

test("malformed heartbeat reads as absent for legacy runs", (context) => {
	const runDir = mkdtempSync(join(tmpdir(), "run-heartbeat-legacy-"));
	context.after(() => rmSync(runDir, { recursive: true, force: true }));
	assert.equal(readHeartbeat(runDir), undefined);
});

test("相位按事件 kind 映射：tool.call 必须是 tool（旧实现读 event.type，恒 undefined → 永远是 thinking）", async () => {
	const { phaseForEvent } = await import("./heartbeat.js");
	assert.equal(phaseForEvent(JSON.stringify({ kind: "session.started", id: "s" })), "spawn");
	assert.equal(phaseForEvent(JSON.stringify({ kind: "turn.started", turn: 1 })), "thinking");
	assert.equal(phaseForEvent(JSON.stringify({ kind: "thinking.delta" })), "thinking");
	assert.equal(phaseForEvent(JSON.stringify({ kind: "tool.call", id: "t", name: "Read" })), "tool");
	assert.equal(phaseForEvent(JSON.stringify({ kind: "tool.result", id: "t", ok: true })), "tool");
	assert.equal(phaseForEvent(JSON.stringify({ kind: "turn.finished", status: "done" })), "finalizing");
	// 反向：半截行与未知 kind 不该改相位
	assert.equal(phaseForEvent('{"kind":"tool.ca'), undefined);
	assert.equal(phaseForEvent(JSON.stringify({ kind: "usage" })), undefined);
});

test("refreshRunHeartbeat 用 kind 推出相位并落盘（codex 的 type 字段写法不再影响判定）", async () => {
	const { refreshRunHeartbeat, readHeartbeat } = await import("./heartbeat.js");
	const { mkdtempSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const d = mkdtempSync(join(tmpdir(), "hb-kind-"));
	try {
		const phase = refreshRunHeartbeat(d, "spawn", JSON.stringify({ kind: "tool.call", id: "t", name: "Bash" }));
		assert.equal(phase, "tool");
		assert.equal(readHeartbeat(d)?.phase, "tool");
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});
