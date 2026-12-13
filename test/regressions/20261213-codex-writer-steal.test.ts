/**
 * 回归（I-078 P4）：codex 撞 `already has an active writer` 时，**只有证明没人持有**才允许解锁。
 *
 * 现场：`bridge/app-server.ts` 的兜底是「没有活租约就 `thread/unsubscribe`」，而租约只在多轮派发时
 * 写（`run/session-loop.ts`）——单次 resume / 续跑在"另一个 Pi 正持有这条 thread"时看起来就是
 * "没有活租约"，于是我们去退订，把对方的 writer 抢走（实测：跨进程退订会成功）。
 *
 * 锁住的契约：
 * 1. 有活持有者（`hasThreadHolder` 为真）→ **不发** `thread/unsubscribe`，只退避重试；
 * 2. 证明没人持有（返 false）→ 发一次退订，然后重试；
 * 3. 反向断言：不是 `active writer` 的错误一律不许当成可解锁（否则真错误被吞成重试）。
 *
 * 输入是原始形态：直接喂真实的 `runAppServerTurn`，用一个只会回这个错误文本的假连接。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAppServerTurn } from "../../extensions/multi-agent/bridge/app-server.js";

const THREAD = "11111111-1111-4111-8111-111111111111";

/** 最小的 app-server 连接替身：只实现 runAppServerTurn 用到的四个成员。 */
function fakeConnection(options: { failWith?: string; onRequest?: (method: string) => void }) {
	const requests: string[] = [];
	return {
		requests,
		request: async (method: string) => {
			requests.push(method);
			options.onRequest?.(method);
			if (options.failWith === undefined) return { thread: { id: THREAD }, turn: { id: "turn-1" } };
			throw new Error(options.failWith);
		},
		subscribe: () => () => {},
		trackTurn: () => {},
		resetTurnStderr: () => {},
	};
}

function drain(generator: AsyncGenerator<unknown>): Promise<void> {
	return (async () => {
		for await (const _ of generator) {
			/* 这条用例只关心 RPC 序列，不关心事件内容 */
		}
	})();
}

test("有活持有者：撞 active writer 只退避，不许发 thread/unsubscribe", async () => {
	const connection = fakeConnection({ failWith: `thread ${THREAD} already has an active writer` });
	await assert.rejects(
		drain(
			runAppServerTurn(connection as never, {
				prompt: "x",
				cwd: "/tmp",
				sandbox: "read",
				resume: THREAD,
				hasThreadHolder: () => true,
			}),
		),
		/already has an active writer/,
	);
	assert.ok(connection.requests.includes("thread/resume"), "必须先尝试 resume");
	assert.ok(
		!connection.requests.includes("thread/unsubscribe"),
		`有活持有者时不许解锁别人的 writer，实际请求：${connection.requests.join(",")}`,
	);
});

test("证明没人持有：允许发一次 thread/unsubscribe 再重试", async () => {
	const connection = fakeConnection({ failWith: `thread ${THREAD} already has an active writer` });
	await assert.rejects(
		drain(
			runAppServerTurn(connection as never, {
				prompt: "x",
				cwd: "/tmp",
				sandbox: "read",
				resume: THREAD,
				hasThreadHolder: () => false,
			}),
		),
		/already has an active writer/,
	);
	// 每轮退避尝试都会先解锁一次（幂等；真正要锁住的是"有持有者时 0 次"）
	assert.ok(
		connection.requests.filter((method) => method === "thread/unsubscribe").length >= 1,
		`证明没人持有时必须解锁，实际请求：${connection.requests.join(",")}`,
	);
});

test("反向断言：不是 active writer 的错误不许触发解锁（真错误不许被吞成重试）", async () => {
	const connection = fakeConnection({ failWith: "model_not_in_accessible_catalog: gpt-x" });
	await assert.rejects(
		drain(
			runAppServerTurn(connection as never, {
				prompt: "x",
				cwd: "/tmp",
				sandbox: "read",
				resume: THREAD,
				hasThreadHolder: () => false,
			}),
		),
		/model_not_in_accessible_catalog|no thread ID/i,
	);
	assert.ok(!connection.requests.includes("thread/unsubscribe"), `非 writer 冲突不许退订，实际请求：${connection.requests.join(",")}`);
});
