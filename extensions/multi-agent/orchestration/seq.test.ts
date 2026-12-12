import assert from "node:assert/strict";
import { test } from "node:test";
import { checkSeqChain, createSeqStamper, type SeqEnvelope } from "./seq.js";

/**
 * seq 信封是「kill -9 后日志可不可信」的唯一判据，锁五条契约：
 * ① 正常链判 ok（反向断言：不许把完好日志误判成 log-incomplete，否则恢复永远停摆）；
 * ② 缺口、③ 重复、④ 回退、⑤ 声明链断裂，各判 log-incomplete 且 reason 精确——
 * reason 判错会把「该停下对账」变成「按错误的分支继续跑」。
 */
test("连续盖章的完整链判 ok", () => {
	const stamper = createSeqStamper();
	const envelopes = [stamper.stamp(), stamper.stamp(), stamper.stamp()];
	assert.deepEqual(envelopes, [
		{ seq: 1, prevSeq: null },
		{ seq: 2, prevSeq: 1 },
		{ seq: 3, prevSeq: 2 },
	]);
	assert.deepEqual(checkSeqChain(envelopes), { status: "ok" });
	assert.deepEqual(checkSeqChain([]), { status: "ok" }, "空日志没有破坏可言，判 ok 交给上层按『零事件』处理");
});

test("seq 缺口判 log-incomplete，reason=gap", () => {
	const broken: SeqEnvelope[] = [
		{ seq: 1, prevSeq: null },
		{ seq: 2, prevSeq: 1 },
		{ seq: 4, prevSeq: 2 },
	];
	const result = checkSeqChain(broken);
	assert.equal(result.status, "log-incomplete");
	assert.equal(result.failure.reason, "gap");
	assert.equal(result.failure.at, 2);
});

test("重复 seq 判 log-incomplete，reason=duplicate", () => {
	const broken: SeqEnvelope[] = [
		{ seq: 1, prevSeq: null },
		{ seq: 2, prevSeq: 1 },
		{ seq: 2, prevSeq: 2 },
	];
	const result = checkSeqChain(broken);
	assert.equal(result.status, "log-incomplete");
	assert.equal(result.failure.reason, "duplicate");
	assert.equal(result.failure.at, 2);
});

// 原来这里有一条 non-monotonic 用例：它的 fixture [{1},{3},{2}] 在第二条就先跳号（gap），
// 根本走不到回退；而真正连续后再回退必然重复某个号（duplicate）。该判词不可达，已从实现删除。

test("声明 prevSeq 与实际前一条不符判 log-incomplete，reason=broken-link", () => {
	const broken: SeqEnvelope[] = [
		{ seq: 1, prevSeq: null },
		{ seq: 2, prevSeq: 1 },
		{ seq: 3, prevSeq: 99 },
	];
	const result = checkSeqChain(broken);
	assert.equal(result.status, "log-incomplete");
	assert.equal(result.failure.reason, "broken-link");
	assert.equal(result.failure.at, 2);
});

test("链头缺失（不是 seq=1/prevSeq=null）同样判 log-incomplete", () => {
	const result = checkSeqChain([{ seq: 2, prevSeq: 1 }]);
	assert.equal(result.status, "log-incomplete");
	assert.equal(result.failure.reason, "gap");
	assert.equal(result.failure.at, 0);
});

test("形状坏（非整数 seq）判 log-incomplete，reason=malformed", () => {
	const result = checkSeqChain([{ seq: 1.5, prevSeq: null }]);
	assert.equal(result.status, "log-incomplete");
	assert.equal(result.failure.reason, "malformed");
});

test("stamper 从恢复点续盖：接上已落盘的最后一条，不断链", () => {
	const survived: SeqEnvelope = { seq: 7, prevSeq: 6 };
	const stamper = createSeqStamper(survived);
	assert.deepEqual(stamper.last, survived);
	const next = stamper.stamp();
	assert.deepEqual(next, { seq: 8, prevSeq: 7 });
	const head = Array.from({ length: 7 }, (_, index) => ({ seq: index + 1, prevSeq: index === 0 ? null : index }));
	assert.deepEqual(checkSeqChain([...head, next]), { status: "ok" });
});
