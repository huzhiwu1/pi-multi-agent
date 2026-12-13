/**
 * attempt-events 归约器的单测：喂**原始 AgentEvent 序列**（不喂预加工的结果字段），
 * 断言 RunResult 字段变化与副作用指令序列。抽出重构（sdk-attempt 事件循环 → 纯函数）
 * 的行为不变性由这里的逐事件断言 + sdk-attempt.test.ts 的既有集成用例共同锁定。
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { AgentEvent } from "../../bridge/transport.js";
import type { RunResult } from "../../core/types.js";
import { createAttemptReduction, reduceAttemptEvent, type AttemptEventContext } from "./attempt-events.js";

function fixtureResult(): RunResult {
	return {
		id: "run-attempt-events",
		name: "attempt-events-test",
		agent: "qoder",
		transport: "sdk-qoder",
		status: "failed",
		exitCode: null,
		durationMs: 0,
		runDir: "/nonexistent/attempt-events-run",
		truncated: false,
		usage: { input: 0, cached: 0, output: 0, reasoning: 0 },
		commands: [],
		messages: [],
		lastMessage: "",
	};
}

const context: AttemptEventContext = { transport: "sdk-qoder", transportLabel: "SDK" };

function reduce(events: AgentEvent[], ctx: AttemptEventContext = context) {
	const result = fixtureResult();
	const reduction = createAttemptReduction();
	const effects = events.flatMap((event) => reduceAttemptEvent(result, reduction, event, ctx));
	return { result, reduction, effects };
}

test("session.started 记 threadId 并交回身份落盘指令，不触发 prompt 确认", () => {
	const { result, effects } = reduce([{ kind: "session.started", id: "thread-42" }]);
	assert.equal(result.threadId, "thread-42");
	// 反向断言：session.started 不在"prompt 已消费"名单里，抽出前也不回调 onPromptAccepted。
	assert.deepEqual(effects, [{ kind: "record-identity", threadId: "thread-42" }]);
});

test("turn.started 只确认 prompt，不改结果字段", () => {
	const { result, effects } = reduce([{ kind: "turn.started", turn: 1 }]);
	assert.deepEqual(effects, [{ kind: "confirm-prompt" }]);
	assert.equal(result.status, "failed");
	assert.equal(result.lastMessage, "");
});

test("message.delta 跨事件累计长度，confirm-prompt 恒先于进度推送", () => {
	const reduction = createAttemptReduction();
	const result = fixtureResult();
	const first = reduceAttemptEvent(result, reduction, { kind: "message.delta", text: "abc" }, context);
	const second = reduceAttemptEvent(result, reduction, { kind: "message.delta", text: "de" }, context);
	assert.equal(reduction.delta, "abcde");
	// 顺序断言：抽出前 confirm 在 switch 之前执行，指令序必须复现（抽出第一版此处漂移过）。
	assert.deepEqual(first, [{ kind: "confirm-prompt" }, { kind: "push-progress", text: "生成中 3 字", force: false }]);
	assert.deepEqual(second, [{ kind: "confirm-prompt" }, { kind: "push-progress", text: "生成中 5 字", force: false }]);
});

test("message.completed 清空 delta 并写入消息列表", () => {
	const reduction = createAttemptReduction();
	const result = fixtureResult();
	reduceAttemptEvent(result, reduction, { kind: "message.delta", text: "片段" }, context);
	reduceAttemptEvent(result, reduction, { kind: "message.completed", text: "完整答复" }, context);
	assert.equal(reduction.delta, "");
	assert.deepEqual(result.messages, ["完整答复"]);
	assert.equal(result.lastMessage, "完整答复");
});

test("tool.result 计命令（前缀随传输）并计数看板工具", () => {
	const sdk = reduce([{ kind: "tool.result", id: "t1", ok: true, summary: "读文件" }]);
	assert.deepEqual(sdk.result.commands, [{ command: "sdk:t1", exitCode: 0 }]);
	assert.equal(sdk.reduction.toolCount, 1);
	assert.deepEqual(sdk.effects, [{ kind: "confirm-prompt" }, { kind: "push-progress", text: "[tool] 读文件", force: true }]);

	const appServer = reduce([{ kind: "tool.result", id: "t2", ok: false }], {
		transport: "app-server",
		transportLabel: "app-server",
	});
	assert.deepEqual(appServer.result.commands, [{ command: "app-server:t2", exitCode: 1 }]);
	assert.deepEqual(appServer.effects[1], { kind: "push-progress", text: "[tool] 返回", force: true });
});

test("reportOnly 下 tool.result 交回中止指令且不记命令，confirm-prompt 先于中止（顺序即抽出前行为）", () => {
	const { result, reduction, effects } = reduce([{ kind: "tool.result", id: "t1", ok: true }], { ...context, reportOnly: true });
	assert.deepEqual(effects, [{ kind: "confirm-prompt" }, { kind: "abort-report-tool" }]);
	// 反向断言：违规工具调用不能被当成正常命令记账。
	assert.deepEqual(result.commands, []);
	assert.equal(reduction.toolCount, 0);
});

test("usage 是可选字段快照：缺省字段保留旧值，credits 单独归并", () => {
	const result = fixtureResult();
	const reduction = createAttemptReduction();
	reduceAttemptEvent(result, reduction, { kind: "usage", input: 10, output: 5, costCredits: 2 }, context);
	reduceAttemptEvent(result, reduction, { kind: "usage", cached: 3 }, context);
	assert.deepEqual(result.usage, { input: 10, cached: 3, output: 5, reasoning: 0 });
	assert.equal(result.credits, 2);
});

test("turn.finished done：残留 delta 补进消息，状态 completed，且该事件确认 prompt", () => {
	// 抽出第一版在这里漂移：turn.finished done 的 confirm-prompt 丢失/错序，整批被回退。
	// 这条用例锁死指令序列——最后一枚指令必须是 confirm-prompt，而不是进度推送。
	const { result, reduction, effects } = reduce([
		{ kind: "message.delta", text: "未收尾的片段" },
		{ kind: "turn.finished", status: "done" },
	]);
	assert.deepEqual(result.messages, ["未收尾的片段"]);
	assert.equal(result.lastMessage, "未收尾的片段");
	assert.equal(result.status, "completed");
	assert.equal(result.exitCode, 0);
	assert.equal(result.error, undefined);
	assert.equal(reduction.finished, true);
	assert.deepEqual(effects, [
		{ kind: "confirm-prompt" },
		{ kind: "push-progress", text: "生成中 6 字", force: false },
		{ kind: "confirm-prompt" },
	]);
});

test("turn.finished failed 带 reason 时错误取原文；blocked 无 reason 时拼传输标签", () => {
	const failed = reduce([{ kind: "turn.finished", status: "failed", reason: "模型超限" }]);
	assert.equal(failed.result.status, "failed");
	assert.equal(failed.result.error, "模型超限");
	assert.equal(failed.result.exitCode, null);
	assert.equal(failed.reduction.finished, true);
	// 反向断言：failed/blocked 不在"prompt 已消费"名单（只有 done 才确认）。
	assert.deepEqual(failed.effects, []);

	const blocked = reduce([{ kind: "turn.finished", status: "blocked" }], { transport: "app-server", transportLabel: "app-server" });
	assert.equal(blocked.result.status, "skipped");
	assert.equal(blocked.result.error, "app-server turn blocked");
	assert.deepEqual(blocked.effects, []);
});

test("unknown 事件不改结果、不发指令（心跳与事件日志仍由调用方逐事件写）", () => {
	const { result, reduction, effects } = reduce([{ kind: "unknown", rawType: "weird", sample: "{}" }]);
	assert.deepEqual(effects, []);
	assert.equal(reduction.finished, false);
	assert.equal(result.status, "failed");
	assert.deepEqual(result.messages, []);
});
