/**
 * `localThreadHolder` 的判据用例：回答"这条 thread 现在有没有本机活持有者"。
 *
 * 判定类用例的规矩（AGENTS.md）：输入用**原始形态**——真实的 attempt.json 文件与真实的
 * 进程判活函数（测试注入活/死），而不是手搓一个 `{held:true}`。
 * 反向断言是重点：一个已经结算的 attempt、或 owner 进程已死的 attempt，都**不许**判成持有者，
 * 否则下一个 run 会白白排队 30s 甚至被判"被别人持有"整轮失败。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { localThreadHolder } from "./thread-holder.js";

const THREAD = "11111111-1111-4111-8111-111111111111";

function runsRoot(context: { after: (fn: () => void) => void }): string {
	const root = mkdtempSync(join(tmpdir(), "thread-holder-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

function plant(root: string, name: string, attempt: Record<string, unknown>): string {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "attempt.json"), JSON.stringify(attempt));
	return dir;
}

const noLease = () => undefined;

test("attempt.json 说 running 且 owner 活着 → 有持有者（这就是「同进程同会话并发」的真实形态）", (t) => {
	const root = runsRoot(t);
	const dir = plant(root, "run-a", { threadId: THREAD, status: "running", ownerPid: 4242, attemptId: "a@1" });
	const holder = localThreadHolder(THREAD, root, () => true, noLease);
	assert.equal(holder?.source, "attempt");
	assert.equal(holder?.pid, 4242);
	assert.equal(holder?.attemptId, "a@1");
	assert.equal(holder?.runDir, dir);
});

test("反向：已结算（status=done）的 attempt 不算持有者——它只是还活着，没在跑这条会话", (t) => {
	const root = runsRoot(t);
	plant(root, "run-done", { threadId: THREAD, status: "done", ownerPid: 4242, attemptId: "a@1" });
	assert.equal(
		localThreadHolder(THREAD, root, () => true, noLease),
		undefined,
	);
});

test("反向：owner 进程已死 → 判陈旧（可接管），不许当成持有者", (t) => {
	const root = runsRoot(t);
	plant(root, "run-dead", { threadId: THREAD, status: "running", ownerPid: 4242, attemptId: "a@1" });
	assert.equal(
		localThreadHolder(THREAD, root, () => false, noLease),
		undefined,
	);
	// 判不了（undefined）也按不可接管处理：宁可等，不许抢
	assert.equal(
		localThreadHolder(THREAD, root, () => undefined, noLease),
		undefined,
	);
});

test("租约在场优先作为持有者来源（它会带 attemptId，调用方能据此判断是不是自己）", (t) => {
	const root = runsRoot(t);
	assert.deepEqual(
		localThreadHolder(
			THREAD,
			root,
			() => true,
			() => ({ pid: 7, attemptId: "lease@1" }),
		),
		{
			runDir: "",
			pid: 7,
			attemptId: "lease@1",
			source: "lease",
		},
	);
});

test("反向：别的 thread / 坏 attempt.json / 读不到的 runs 根都不许判成持有者", (t) => {
	const root = runsRoot(t);
	plant(root, "other-thread", { threadId: "22222222-2222-4222-8222-222222222222", status: "running", ownerPid: 4242 });
	plant(root, "broken", { notEvenClose: true });
	mkdirSync(join(root, "empty-run"), { recursive: true });
	assert.equal(
		localThreadHolder(THREAD, root, () => true, noLease),
		undefined,
	);
	assert.equal(
		localThreadHolder(THREAD, join(root, "does-not-exist"), () => true, noLease),
		undefined,
	);
});
