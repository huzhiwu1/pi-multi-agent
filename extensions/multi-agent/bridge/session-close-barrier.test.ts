/**
 * 关闭屏障的契约用例：回答"resume 前有没有可能撞上一个仍在关闭的会话槽"。
 *
 * 用真实形态：登记一个**未完成**的关闭 promise，再发起 resume 判定——
 * 屏障必须在关闭完成之后才放行；反向断言：没有登记时立即放行、且登记过的不会误删别人的。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { resetSessionCloseBarrierForTest, trackSessionClose, waitForSessionClose } from "./session-close-barrier.js";

const SESSION = "22222222-2222-4222-8222-222222222222";

test("关闭未完成时 resume 必须等它（另一个 run 拿到租约也不能立刻打开会话）", async () => {
	resetSessionCloseBarrierForTest();
	let closed = false;
	let release!: () => void;
	const closing = new Promise<void>((resolve) => {
		release = () => {
			closed = true;
			resolve();
		};
	});
	trackSessionClose(SESSION, closing);
	let passed = false;
	const waiting = waitForSessionClose(SESSION).then(() => {
		passed = true;
	});
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(passed, false, "关闭没完成前不许放行");
	assert.equal(closed, false);
	release();
	await waiting;
	assert.equal(passed, true);
	assert.equal(closed, true);
});

test("反向：没有登记（或不是这条会话）时立即放行，不许把无关的 resume 拖住", async () => {
	resetSessionCloseBarrierForTest();
	let release!: () => void;
	trackSessionClose(SESSION, new Promise<void>((resolve) => (release = resolve)));
	const startedAt = Date.now();
	await waitForSessionClose("33333333-3333-4333-8333-333333333333");
	await waitForSessionClose(undefined);
	assert.ok(Date.now() - startedAt < 100, "别的会话/没有会话时不许等");
	release();
});

test("关闭失败也要放行（close 抛错不能变成永久阻塞）", async () => {
	resetSessionCloseBarrierForTest();
	trackSessionClose(SESSION, Promise.reject(new Error("close failed")));
	const startedAt = Date.now();
	await waitForSessionClose(SESSION);
	assert.ok(Date.now() - startedAt < 100, "关闭失败必须放行，否则后续 resume 全被堵死");
});
