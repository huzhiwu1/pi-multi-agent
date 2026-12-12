import assert from "node:assert/strict";
import { test } from "node:test";
import { compileTurnPrompt, createSteeringQueue, needsAnotherTurn } from "./session.js";

test("队列：未送达的才会被取出，落结局后不再重复", () => {
	const q = createSteeringQueue();
	q.push("只新增 docs/changes/");
	assert.equal(q.pending(), 1);
	const batch = q.drainUndelivered();
	assert.equal(batch.length, 1);
	q.markDelivered(batch, 2);
	assert.equal(q.pending(), 0);
	assert.equal(q.all()[0].outcome, "applied");
	assert.equal(q.all()[0].deliveredAtTurn, 2);
	// 再 drain 为空，不会重复投递
	assert.equal(q.drainUndelivered().length, 0);
});

test("会话已结束：未送达的消息标 dropped 且带原因（不许静默丢）", () => {
	const q = createSteeringQueue();
	q.push("太晚了");
	const batch = q.drainUndelivered();
	q.markDelivered(batch, 3, true);
	assert.equal(q.all()[0].outcome, "dropped");
	assert.match(q.all()[0].droppedReason ?? "", /session finished/);
});

test("组下一轮 prompt：固定头 + 增量 + 未完成；无增量时不出现空标题", () => {
	const q = createSteeringQueue();
	q.push("别改 current-architecture.md");
	const text = compileTurnPrompt({
		task: "写 12 个文件",
		turn: 2,
		deltas: q.drainUndelivered(),
		remaining: ["03-feishu.md（未开始）"],
	});
	assert.match(text, /^继续上一轮/);
	assert.match(text, /## 期间新增的指令/);
	assert.match(text, /1\. 别改 current-architecture\.md/);
	assert.match(text, /## 仍未完成/);
	assert.match(text, /03-feishu\.md/);

	const bare = compileTurnPrompt({ task: "x", turn: 2, deltas: [] });
	assert.doesNotMatch(bare, /期间新增的指令/);
	assert.doesNotMatch(bare, /仍未完成/);
});

test("固定头字节稳定：不同 turn/任务下首行一致（缓存前缀不破）", () => {
	const a = compileTurnPrompt({ task: "A", turn: 2, deltas: [] });
	const b = compileTurnPrompt({ task: "B", turn: 5, deltas: [] });
	assert.equal(a.split("\n")[0], b.split("\n")[0]);
});

test("是否需要下一轮：按预算、待送达消息、未完成目标判定", () => {
	assert.equal(needsAnotherTurn({ pending: 0, remaining: [], maxTurns: 5, turn: 1 }), false);
	assert.equal(needsAnotherTurn({ pending: 1, remaining: [], maxTurns: 5, turn: 1 }), true);
	assert.equal(needsAnotherTurn({ pending: 0, remaining: ["a.md"], maxTurns: 5, turn: 1 }), true);
	assert.equal(needsAnotherTurn({ pending: 3, remaining: ["a.md"], maxTurns: 2, turn: 2 }), false);
	assert.equal(needsAnotherTurn({ pending: 0, maxTurns: 3, turn: 1, submittedReport: () => false }), true);
	assert.equal(needsAnotherTurn({ pending: 0, maxTurns: 3, turn: 1, submittedReport: () => true }), false);
	assert.equal(needsAnotherTurn({ pending: 0, maxTurns: 2, turn: 2, submittedReport: () => false }), false);
});
