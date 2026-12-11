import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHook, readBoundaryLog, reportHook, spawnHook } from "./boundary-evidence.js";

/**
 * 三个钩子必须满足：会写进 meta.json、对账能检出缺失、失败不抛（取证是辅助手段）。
 */
test("spawn/connect/report 三个钩子都写进 meta.boundary.events，且对账能检出缺失", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "bound-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	// meta.json 不存在时也能正常写（钩子内部创建）
	spawnHook(dir, "", 0, 1000);
	connectHook(dir, ["chrome-devtools", "pi-report"], ["pi-report"]);
	reportHook(dir, true);
	const events = readBoundaryLog(dir);
	assert.equal(events.length, 3);
	const connect = events.find((e) => e.kind === "connect");
	assert.ok(connect);
	assert.equal(connect.ok, false);
	assert.match(connect.detail, /断开：chrome-devtools/);
});

test("取证失败不抛：空目录也能正常返回", () => {
	assert.equal(readBoundaryLog("/nonexistent/boundary-dir").length, 0);
});

test("report 钩子失败时带原因（一条记录要能回答'哪里断的 + 为什么断'）", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "bound-why-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	reportHook(dir, false, "SDK turn failed");
	const events = readBoundaryLog(dir);
	assert.equal(events[0].ok, false);
	assert.match(events[0].detail, /未收到 report\.json/);
	assert.match(events[0].detail, /SDK turn failed/, "必须带原因，否则只说了半句话");
});
