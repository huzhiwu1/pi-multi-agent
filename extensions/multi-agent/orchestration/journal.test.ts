/**
 * 日志 fold 的用例。评审打回过五条「假绿」，这里按它的清单补齐：
 * 终态不可改写（含**第一条没有结论**的洞）、同 status 不同 reason 保留第一条、
 * intent 晚到不能把 settled 打回 launched、跨 run 的 seq 链互不影响、空日志是合法而非损坏、
 * 形状坏的自家条目必须报 log-incomplete 而不是被当成"没有记录"。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { foldJournal, type DispatchPayload, type JournalEntry } from "./journal.js";

const kind = "orchestration.dispatch";
const entry = (data: DispatchPayload): JournalEntry => ({ kind, data });
const intent = (runId: string, seq: number, prevSeq: number | null): JournalEntry =>
	entry({ runId, kind: "intent", seq, prevSeq, at: 1, agent: "codex", briefRef: "b.md" });
const settled = (runId: string, seq: number, prevSeq: number | null, status: string, reason?: string): JournalEntry =>
	entry({ runId, kind: "settled", seq, prevSeq, at: 2, status, reason });

function runsOf(entries: readonly JournalEntry[]) {
	const result = foldJournal(entries);
	assert.equal(result.status, "ok", `期望合法日志，实际：${result.status === "log-incomplete" ? result.reason : ""}`);
	if (result.status !== "ok") throw new Error("unreachable");
	return result.runs;
}

test("intent → settled：相位 settled，终态与元信息都保留", () => {
	const runs = runsOf([intent("r1", 1, null), settled("r1", 2, 1, "done")]);
	assert.equal(runs.length, 1);
	assert.equal(runs[0].phase, "settled");
	assert.equal(runs[0].status, "done");
	assert.equal(runs[0].agent, "codex");
});

test("只有 intent：phase=launched（还没结论，不能当结束）", () => {
	assert.equal(runsOf([intent("r1", 1, null)])[0].phase, "launched");
});

test("终态不可改写：第一条 status=done，后到 failed 只留 anomaly", () => {
	const runs = runsOf([intent("r1", 1, null), settled("r1", 2, 1, "done"), settled("r1", 3, 2, "failed")]);
	assert.equal(runs[0].status, "done", "终态一旦写下不许被后续条目改写");
	assert.equal(runs[0].settlings, 2);
	assert.match(String(runs[0].anomaly), /later settled as failed/, "冲突必须留痕");
});

test("终态不可改写（评审指的洞）：第一条缺少 reason，后到条目的 reason 不能顶替", () => {
	const runs = runsOf([intent("r1", 1, null), settled("r1", 2, 1, "done"), settled("r1", 3, 2, "done", "later-reason")]);
	assert.equal(runs[0].status, "done");
	assert.equal(runs[0].reason, undefined, "第一条没有 reason 就是没有，不能被后到的顶替");
	assert.equal(runs[0].anomaly, undefined, "结论相同不算异常");
});

test("同 status 不同 reason：保留第一条 reason，不静默替换", () => {
	const runs = runsOf([intent("r1", 1, null), settled("r1", 2, 1, "failed", "first"), settled("r1", 3, 2, "failed", "second")]);
	assert.equal(runs[0].reason, "first");
});

test("intent 晚到不能把 settled 打回 launched", () => {
	const runs = runsOf([intent("r1", 1, null), settled("r1", 2, 1, "done"), intent("r1", 3, 2)]);
	assert.equal(runs[0].phase, "settled");
	assert.equal(runs[0].status, "done");
	assert.equal(runs[0].intents, 2);
});

test("每个 run 一条 seq 链：两个 run 各自从 1 开始发号互不影响（F1）", () => {
	const runs = runsOf([intent("r1", 1, null), settled("r1", 2, 1, "done"), intent("r2", 1, null), settled("r2", 2, 1, "failed")]);
	assert.equal(runs.length, 2, "两条独立链都应被接受（早期实现会在这里判 duplicate 并毒化日志）");
	assert.deepEqual(
		runs.map((run) => [run.runId, run.status]),
		[
			["r1", "done"],
			["r2", "failed"],
		],
	);
});

test("单个 run 内缺口：log-incomplete 且指名是哪个 run", () => {
	const result = foldJournal([intent("r1", 1, null), settled("r1", 3, 1, "done")]);
	assert.equal(result.status, "log-incomplete");
	assert.match(String(result.status === "log-incomplete" ? result.reason : ""), /^r1: gap/, "必须报出坏的是哪个 run");
});

test("空日志是合法的（不是损坏）", () => {
	const result = foldJournal([]);
	assert.equal(result.status, "ok");
	assert.deepEqual(result.status === "ok" ? result.runs : [], []);
});

test("自家条目形状坏（settled 缺 status / runId 空串）→ log-incomplete，不许静默丢", () => {
	for (const bad of [
		{ runId: "r1", kind: "settled", seq: 1, prevSeq: null, at: 1 },
		{ runId: "", kind: "intent", seq: 1, prevSeq: null, at: 1 },
		{ runId: "r1", kind: "intent", seq: "1", prevSeq: null, at: 1 },
	]) {
		const result = foldJournal([{ kind, data: bad }]);
		assert.equal(result.status, "log-incomplete", `形状坏必须报损坏：${JSON.stringify(bad)}`);
		assert.match(String(result.status === "log-incomplete" ? result.reason : ""), /malformed/);
	}
});

test("只 settled、没有 intent：允许（agent/briefRef 缺省）", () => {
	const runs = runsOf([settled("r1", 1, null, "failed", "crashed-before-intent")]);
	assert.equal(runs[0].phase, "settled");
	assert.equal(runs[0].intents, 0);
});

test("非本模块的条目被忽略（同一会话里还有别的 entry）", () => {
	const runs = runsOf([{ kind: "pi.user", data: { anything: 1 } }, intent("r1", 1, null)]);
	assert.equal(runs.length, 1);
});
