/**
 * 日志 fold 的用例。重点在**不该被改写的东西**：
 * 终态写一次就不再变；重复上报不算错；链坏了必须报 log-incomplete 而不是给出一个"看起来对"的相位。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { foldJournal, type DispatchPayload } from "./journal.js";

const intent = (runId: string, seq: number, prevSeq: number | null): { data: DispatchPayload } => ({
	data: { runId, kind: "intent", seq, prevSeq, at: 1, agent: "codex", briefRef: "b.md" },
});
const settled = (runId: string, seq: number, prevSeq: number, status: string): { data: DispatchPayload } => ({
	data: { runId, kind: "settled", seq, prevSeq, at: 2, status },
});

test("intent → settled：相位从 launched 变 settled，终态保留", () => {
	const result = foldJournal([intent("r1", 1, null), settled("r1", 2, 1, "done")]);
	assert.equal(result.logIncomplete, undefined);
	assert.equal(result.runs.length, 1);
	assert.equal(result.runs[0].phase, "settled");
	assert.equal(result.runs[0].status, "done");
	assert.equal(result.runs[0].agent, "codex", "intent 里的元信息要带到终态");
});

test("只有 intent：相位是 launched（还没结论，不能当结束）", () => {
	const result = foldJournal([intent("r1", 1, null)]);
	assert.equal(result.runs[0].phase, "launched");
	assert.equal(result.runs[0].status, undefined);
});

test("重复 settled 不改写终态（第一条为准，并在 reason 里留痕）", () => {
	const result = foldJournal([intent("r1", 1, null), settled("r1", 2, 1, "failed"), settled("r1", 3, 2, "done")]);
	assert.equal(result.runs[0].status, "failed", "终态一旦写下不许被后续条目改写");
	assert.match(String(result.runs[0].reason), /later settled as done/, "冲突要留痕，不能悄悄吞掉");
});

test("seq 链缺口：返回 log-incomplete，不给出任何相位（禁止重派的前提）", () => {
	// prevSeq 声明正确、只是 seq 跳号（3 而非 2）：这样才会命中 gap 而不是 broken-link
	const result = foldJournal([intent("r1", 1, null), settled("r1", 3, 1, "done")]);
	assert.match(String(result.logIncomplete), /gap/, "缺号必须判 log-incomplete");
	assert.equal(result.runs.length, 0, "日志不完整时不能把 fold 结果当真");
});

test("非本模块的条目被忽略（同一会话里可能还有别的 entry）", () => {
	const result = foldJournal([{ data: { something: "else" } }, intent("r1", 1, null)]);
	assert.equal(result.runs.length, 1);
});
