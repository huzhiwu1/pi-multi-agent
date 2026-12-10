import assert from "node:assert/strict";
import { test } from "node:test";
import { compactSteeringReceipt, summarizeSteeringReceipt, type SteeringReceiptEntry } from "./steering.js";

/**
 * steering 回执是**持久格式**：`receipt.json` 里要能脱离会话再次读出"投递了几条、丢了几条、为什么"。
 * 汇总条目也在这条时间线上，所以压缩后再汇总不能少计——这条约束最容易在改动里被破坏，
 * 破坏后表现是"回执里的数字比实际少"，没人会当场发现。
 */
const entry = (turn: number, status: "applied" | "dropped", reason?: string): SteeringReceiptEntry => ({
	turn,
	status,
	...(reason ? { reason } : {}),
});

test("不超过上限时原样返回（不改写历史条目形状）", () => {
	const entries = [entry(1, "applied"), entry(2, "dropped", "该轮已结束")];
	assert.deepEqual(compactSteeringReceipt(entries), entries);
});

test("超过上限时保留前 N-1 条 + 一条汇总，汇总项占最后一格", () => {
	const entries = Array.from({ length: 60 }, (_, i) => entry(i + 1, i % 2 ? "dropped" : "applied", i % 2 ? "赶不上这一轮" : undefined));
	const compacted = compactSteeringReceipt(entries);
	assert.equal(compacted.length, 50);
	const summary = compacted[compacted.length - 1];
	assert.match(String(summary.reason), /^汇总：\d+ 次生效 \/ \d+ 次丢弃/);
	assert.equal(summary.turn, 60, "汇总项记录它覆盖到的最后一轮");
	assert.equal(summary.status, "dropped", "有丢弃时汇总项标 dropped（否则看起来全成功）");
});

test("汇总项再汇总不丢计数", () => {
	const entries = Array.from({ length: 60 }, (_, i) => entry(i + 1, i % 2 ? "dropped" : "applied", i % 2 ? "赶不上这一轮" : undefined));
	const twice = compactSteeringReceipt(compactSteeringReceipt(entries));
	const { applied, dropped } = summarizeSteeringReceipt(twice);
	assert.equal(applied + dropped, 60, `总数必须守恒，实际 ${applied}+${dropped}`);
	assert.equal(applied, 30);
	assert.equal(dropped, 30);
});

test("reason 去重；pending 只在有值时出现（保持旧回执形状）", () => {
	const result = summarizeSteeringReceipt([entry(1, "dropped", "a"), entry(2, "dropped", "a"), entry(3, "dropped", "b")]);
	assert.deepEqual(result, { applied: 0, dropped: 3, reasons: ["a", "b"] });
	assert.ok(!("deferred" in result), "没有待投递时不该多出字段");
	assert.equal(summarizeSteeringReceipt([], 2).deferred, 2);
});
