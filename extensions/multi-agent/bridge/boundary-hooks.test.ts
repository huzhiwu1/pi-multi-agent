/** 回归：connectHook 对账能检出 MCP 缺失（移植自 cc-fleet forward-fail 模式） */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHook, readBoundaryLog, spawnHook } from "../core/boundary-evidence.js";

test("connectHook MCP 缺失时写 JSONL 且含断开信息", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "bound-hooks-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	spawnHook(dir, "", 0, 1000);
	connectHook(dir, ["chrome-devtools", "pi-report"], ["pi-report"]);
	const events = readBoundaryLog(dir);
	assert.equal(events.length, 2);
	const conn = events.find((e) => e.kind === "connect");
	assert.ok(conn);
	assert.equal(conn.ok, false);
	assert.match(conn.detail, /断开/);
});

test("readBoundaryLog 读 JSONL 格式（非 meta.json 旧格式）", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "bound-jsonl-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	spawnHook(dir, "", 0, 500);
	const events = readBoundaryLog(dir);
	assert.equal(events.length, 1);
	assert.equal(events[0].kind, "spawn");
	// 不是读 meta.json——应该不存在该文件
	assert.ok(!events.some((e) => (e as any).meta));
});
