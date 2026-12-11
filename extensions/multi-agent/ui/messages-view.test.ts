import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pushMessage } from "../core/message-channel.js";
import { renderTimeline, unansweredCount } from "./messages-view.js";

/**
 * 时间线是"agent 在想什么"的唯一视图，三条要锁住：
 * ① 全量视图按时间顺序、带类型与方向；② 待答视图只列没被答复的 question/blocker；
 * ③ 空目录给一句人话，不是空数组（渲染层不该出现"什么都没有"的空白）。
 */
function dir(t: { after: (fn: () => void) => void }) {
	const d = mkdtempSync(join(tmpdir(), "msgs-"));
	t.after(() => rmSync(d, { recursive: true, force: true }));
	return d;
}

test("全量时间线：类型 + 方向 + 正文，按时间排序", (t) => {
	const d = dir(t);
	pushMessage(d, { id: "m1", from: "agent", to: "lead", type: "question", body: "接口返回什么？", ts: 1000 });
	pushMessage(d, { id: "m2", from: "lead", to: "agent", type: "answer", body: "/v2/route", ts: 2000, replyTo: "m1" });
	const lines = renderTimeline(d, { now: 2000 });
	assert.equal(lines.length, 2);
	assert.match(lines[0], /^问 lead ← 接口返回什么？/);
	assert.match(lines[1], /^答 agent → \/v2\/route/);
});

test("待答视图只列未答复的 question/blocker；答复后消失", (t) => {
	const d = dir(t);
	pushMessage(d, { id: "m1", from: "agent", to: "lead", type: "question", body: "Q1", ts: 1 });
	pushMessage(d, { id: "m2", from: "agent", to: "lead", type: "discovery", body: "D1", ts: 2 });
	assert.equal(unansweredCount(d), 1);
	assert.equal(renderTimeline(d, { onlyUnanswered: true }).length, 1);
	pushMessage(d, { id: "m3", from: "lead", to: "agent", type: "answer", body: "A1", ts: 3, replyTo: "m1" });
	assert.equal(unansweredCount(d), 0);
	assert.match(renderTimeline(d, { onlyUnanswered: true }).join("\n"), /没有待答消息/);
});

test("空目录给人话而不是空数组", (t) => {
	const d = dir(t);
	assert.match(renderTimeline(d).join("\n"), /还没有消息/);
});

test("长正文被截断（时间线要能扫）", (t) => {
	const d = dir(t);
	pushMessage(d, { id: "m1", from: "agent", to: "lead", type: "info", body: "x".repeat(300), ts: 1 });
	const line = renderTimeline(d, { now: 1 })[0];
	assert.ok(line.length < 160, `不该被长消息占满屏：${line.length}`);
	assert.match(line, /…/);
});

test("只有 type=answer 算答复：追问带的 replyTo 不会把原问题移出待答列表", async () => {
	const { pushMessage, unansweredMessages } = await import("../core/message-channel.js");
	const { mkdtempSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const dir = mkdtempSync(join(tmpdir(), "mv-reply-"));
	try {
		pushMessage(dir, { id: "q1", from: "agent", to: "lead", type: "question", body: "接口返回什么？", ts: 1 });
		// 追问：type=question 但带 replyTo 指向 q1（契约允许）
		pushMessage(dir, { id: "q2", from: "agent", to: "lead", type: "question", body: "追问：是 /v2 吗？", ts: 2, replyTo: "q1" });
		assert.equal(unansweredMessages(dir).length, 2, "追问不是答复，两条都还没答");
		pushMessage(dir, { id: "a1", from: "lead", to: "agent", type: "answer", body: "/v2/route", ts: 3, replyTo: "q1" });
		assert.deepEqual(
			unansweredMessages(dir).map((m) => m.id),
			["q2"],
			"只有真正的 answer 才闭合 q1",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
