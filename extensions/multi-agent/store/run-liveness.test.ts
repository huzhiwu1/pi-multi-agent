/**
 * 判活三态的**穷举**用例。
 *
 * 为什么值得穷举：这个结论直接决定"要不要 rm 目录"，而且出错不可逆。
 * 3 条真源 × 缺省组合只有有限几种，全部列出来比"顺手造两条"可靠得多。
 * 反向断言最重要的一条：**unknown 不许被当成死**（否则 Pi 一次 kill -9 就删掉别人的活）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { judgeLiveness } from "./run-liveness.js";

const alive = (pid?: number) => pid === 4242;
const dead = () => false;

test("规则 1：attempt 说在跑 + owner 活着 → alive", () => {
	assert.deepEqual(judgeLiveness({ attempt: { status: "running", ownerPid: 4242 } }, alive).state, "alive");
});

test("规则 2/3：owner 死了但作业还在跑 → alive（子 CLI 可能活着）", () => {
	const verdict = judgeLiveness({ attempt: { status: "running", ownerPid: 1 }, job: { status: "running", ownerPid: 4242 } }, alive);
	assert.equal(verdict.state, "alive");
	assert.match(verdict.reason, /job/);
});

test("规则 4：别的进程有在场标记 → alive", () => {
	assert.equal(judgeLiveness({ presence: true }, dead).state, "alive");
});

test("规则 5：日志已 settle → terminal（终态是事实）", () => {
	assert.equal(judgeLiveness({ journal: { phase: "settled" } }, dead).state, "terminal");
});

test("规则 6：attempt 说 done → terminal", () => {
	assert.equal(judgeLiveness({ attempt: { status: "done" } }, dead).state, "terminal");
});

test("反向：什么都没说 → unknown，**绝不是 terminal**", () => {
	const verdict = judgeLiveness({}, dead);
	assert.equal(verdict.state, "unknown");
	assert.notEqual(verdict.state, "terminal", "unknown 被判死会导致清理误删活 run");
});

test("反向：owner 死了但 attempt 仍 running、也无作业证据 → unknown（不许直接判死）", () => {
	assert.equal(judgeLiveness({ attempt: { status: "running", ownerPid: 1 } }, dead).state, "unknown");
});

test("反向：进程探测返回 undefined（身份不可验证）按没有证据处理", () => {
	const unknownAlive = () => undefined;
	assert.equal(judgeLiveness({ attempt: { status: "running", ownerPid: 7 } }, unknownAlive).state, "unknown");
});
