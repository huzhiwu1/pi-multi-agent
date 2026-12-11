import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { renderLogTimeline } from "./log-view.js";

function dir(t: { after: (fn: () => void) => void }) {
	const d = mkdtempSync(join(tmpdir(), "log-view-"));
	t.after(() => rmSync(d, { recursive: true, force: true }));
	return d;
}
function events(d: string, list: unknown[]) {
	writeFileSync(join(d, "events.jsonl"), `${list.map((event) => JSON.stringify(event)).join("\n")}\n`);
}
function heartbeat(d: string, phase: string, at: number) {
	writeFileSync(join(d, "heartbeat.json"), JSON.stringify({ phase, at, pid: process.pid }));
}

test("有事件 + 心跳 → 阶段/心跳/工具调用三段齐全", (t) => {
	const d = dir(t);
	events(d, [
		{ kind: "session.started", id: "s1", ts: 1 },
		{ kind: "tool.call", id: "t1", name: "Read", summary: "src/a.ts", ts: 2 },
		{ kind: "tool.result", id: "t1", ok: true, ts: 3 },
	]);
	heartbeat(d, "tool", Date.now() - 3000);
	const out = renderLogTimeline(d).lines.join("\n");
	assert.match(out, /阶段 tool/);
	assert.match(out, /心跳 3s 前/);
	assert.match(out, /最近工具调用/);
	assert.match(out, /Read src\/a\.ts/);
	assert.doesNotMatch(out, /可能卡住/);
});

test("没有任何事件 → 人话，不是空数组", (t) => {
	const d = dir(t);
	const out = renderLogTimeline(d).lines.join("\n");
	assert.match(out, /还没有事件记录/);
});

test("有事件但没有心跳（老版本 run）→ 如实说明，不假装正常", (t) => {
	const d = dir(t);
	events(d, [{ kind: "message.delta", text: "x", ts: 1 }]);
	const out = renderLogTimeline(d).lines.join("\n");
	assert.match(out, /没有心跳记录/);
	assert.match(out, /还没有工具调用记录.*输出文字/);
});

test("心跳超过看门狗阈值 → 明确写可能卡住，且 stalled=true", (t) => {
	const d = dir(t);
	events(d, [{ kind: "tool.call", id: "t1", name: "Read", ts: 1 }]);
	heartbeat(d, "tool", Date.now() - 3600_000);
	const result = renderLogTimeline(d);
	assert.equal(result.stalled, true);
	assert.match(result.lines.join("\n"), /可能卡住/);
});

test("工具失败次数单独计数（扫日志时不用逐条看 ok 字段）", (t) => {
	const d = dir(t);
	events(d, [
		{ kind: "tool.result", id: "t1", ok: false, ts: 1 },
		{ kind: "tool.result", id: "t2", ok: false, ts: 2 },
		{ kind: "tool.result", id: "t3", ok: true, ts: 3 },
	]);
	heartbeat(d, "tool", Date.now());
	assert.match(renderLogTimeline(d).lines.join("\n"), /工具失败 2 次/);
});

test("exec 路径的工具调用（codex 原始事件 item.completed + command_execution）也要显示", (t) => {
	const d = dir(t);
	// exec 路径写的是 codex 原始 JSON：字段 type / item.type
	events(d, [
		{ type: "thread.started", ts: 1 },
		{ type: "item.started", item: { type: "command_execution", command: "cat README.md" }, ts: 2 },
		{ type: "item.completed", item: { type: "command_execution", command: "cat README.md", exit_code: 0 }, ts: 3 },
		{ type: "item.completed", item: { type: "command_execution", command: "npm test", exit_code: 1 }, ts: 4 },
	]);
	heartbeat(d, "tool", Date.now());
	const out = renderLogTimeline(d).lines.join("\n");
	assert.match(out, /Bash cat README\.md/, "exec 路径必须能看到工具调用（只认 kind=tool.call 时这里是空的）");
	assert.match(out, /工具失败 1 次/, "exit_code !== 0 要计入失败");
});
