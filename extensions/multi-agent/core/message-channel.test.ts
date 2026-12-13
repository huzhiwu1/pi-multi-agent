import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	isSent,
	markSent,
	nextMessageId,
	pushMessage,
	readMessages,
	replyMessage,
	route,
	unansweredMessages,
	type ChannelMessage,
} from "./message-channel.js";
/**
 * 消息通道是"唯一通信原语"的基石——所以测试必须锁住：幂等写、时序保序、未答消息只返回 question/blocker。
 */
function runDir(t: { after: (fn: () => void) => void }) {
	const dir = mkdtempSync(join(tmpdir(), "msg-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("写 → 读 → 保序，且同 id 幂等", (t) => {
	const dir = runDir(t);
	const m1: ChannelMessage = { id: "msg-001", from: "agent", to: "lead", type: "question", body: "Q1", ts: 100 };
	const m2: ChannelMessage = { id: "msg-002", from: "lead", to: "agent", type: "answer", body: "A1", ts: 200, replyTo: "msg-001" };
	pushMessage(dir, m1);
	pushMessage(dir, m2);
	pushMessage(dir, m1); // 幂等：重复写不新增
	const msgs = readMessages(dir);
	assert.equal(msgs.length, 2);
	assert.equal(msgs[0].id, "msg-001");
	assert.equal(msgs[1].body, "A1");
});

test("unansweredMessages 只挑 question 和 blocker，不挑 answer/info", (t) => {
	const dir = runDir(t);
	pushMessage(dir, { id: "m1", from: "agent", to: "lead", type: "question", body: "?", ts: 1 });
	pushMessage(dir, { id: "m2", from: "agent", to: "lead", type: "info", body: "ok", ts: 2 });
	pushMessage(dir, { id: "m3", from: "agent", to: "lead", type: "blocker", body: "block", ts: 3 });
	pushMessage(dir, { id: "m4", from: "lead", to: "agent", type: "answer", body: "a", ts: 4, replyTo: "m1" });
	assert.equal(unansweredMessages(dir).length, 1); // 只有 m3 是 blocker 且未答
	assert.equal(unansweredMessages(dir)[0].id, "m3");
});

test("replyMessage 自动反向 from/to 并填 replyTo", () => {
	const original: ChannelMessage = { id: "q1", from: "agent", to: "lead", type: "question", body: "x?", ts: 1 };
	const reply = replyMessage(original, "yes", "a1");
	assert.equal(reply.from, "lead");
	assert.equal(reply.to, "agent");
	assert.equal(reply.replyTo, "q1");
	assert.equal(reply.type, "answer");
});

test("nextMessageId 用 ts+pid+seq 生成唯一 id（防并发竞态）", (t) => {
	runDir(t); // 仅用于构建 fixture 目录
	const id1 = nextMessageId();
	const id2 = nextMessageId();
	// ts+pid+进程内 seq：同毫秒连调也必须不同（评审发现的撞号 bug）
	assert.match(id1, /^msg-\d+-\d+-\d+$/);
	assert.match(id2, /^msg-\d+-\d+-\d+$/);
	assert.notEqual(id1, id2, "同毫秒两次调用不能撞号——撞了 claimed=false 会静默丢消息");
});

test("markSent / isSent：投递标记幂等，不影响消息本身", (t) => {
	const dir = runDir(t);
	pushMessage(dir, { id: "m1", from: "lead", to: "agent", type: "answer", body: "x", ts: 1 });
	assert.equal(isSent(dir, "m1"), false);
	markSent(dir, "m1", "steer");
	assert.equal(isSent(dir, "m1"), true);
	markSent(dir, "m1", "steer"); // 幂等
	assert.equal(readMessages(dir).length, 1, "标记不该新增消息");
});

test("route：task-<id> 通过 lookup 解析到目标 runDir；非 task 前缀返回 undefined", () => {
	const lookup = (id: string) => (id === "fix-api" ? "/runs/run-api" : undefined);
	assert.equal(route("task-fix-api", lookup), "/runs/run-api");
	assert.equal(route("task-ghost", lookup), undefined);
	assert.equal(route("lead", lookup), undefined);
	assert.equal(route("agent", lookup), undefined);
});

test("requestId 幂等：同一 requestId 只落一条消息，重复投递标 deduped 且返回原消息", () => {
	const root = mkdtempSync(join(tmpdir(), "msg-req-"));
	try {
		const first = pushMessage(root, { id: "msg-1", from: "lead", to: "agent", type: "info", body: "第一次", ts: 1 }, "req-A");
		assert.equal(first.claimed, true);
		assert.equal(first.deduped, false);
		const second = pushMessage(root, { id: "msg-2", from: "lead", to: "agent", type: "info", body: "重投", ts: 2 }, "req-A");
		assert.equal(second.claimed, false);
		assert.equal(second.deduped, true, "同一 requestId 必须判为重复");
		assert.equal(second.message.body, "第一次", "返回的是既有消息，不是这次的新内容");
		assert.equal(readMessages(root).length, 1, "磁盘上只能有一条");
		// 不同 requestId 是两次真实投递
		assert.equal(
			pushMessage(root, { id: "msg-3", from: "lead", to: "agent", type: "info", body: "另一条", ts: 3 }, "req-B").claimed,
			true,
		);
		assert.equal(readMessages(root).length, 2);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("不传 requestId 时行为与今天完全一致（每次都落盘，不去重）", () => {
	const root = mkdtempSync(join(tmpdir(), "msg-noreq-"));
	try {
		pushMessage(root, { id: "msg-4", from: "lead", to: "agent", type: "info", body: "同一文本", ts: 1 });
		const again = pushMessage(root, { id: "msg-5", from: "lead", to: "agent", type: "info", body: "同一文本", ts: 2 });
		assert.equal(again.claimed, true);
		assert.equal(again.deduped, false);
		assert.equal(readMessages(root).length, 2, "没有 requestId 就没有去重依据");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("非法 requestId 直接报错，且不落盘（外部输入边界）", () => {
	const root = mkdtempSync(join(tmpdir(), "msg-badreq-"));
	try {
		for (const bad of ["", "../etc/passwd", "a".repeat(200), "with space", "semi;colon"]) {
			assert.throws(
				() => pushMessage(root, { id: "msg-6", from: "lead", to: "agent", type: "info", body: "x", ts: 1 }, bad),
				/非法 requestId/,
				`${JSON.stringify(bad)} 必须被拒`,
			);
		}
		assert.equal(readMessages(root).length, 0, "报错时不许留下任何消息");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
