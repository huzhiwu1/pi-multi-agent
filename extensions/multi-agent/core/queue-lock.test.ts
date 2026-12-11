import assert from "node:assert/strict";
import { test } from "node:test";
import { createQueueLock } from "./queue-lock.js";

test("acquire → release → 再 acquire", async () => {
	const lock = createQueueLock("test-1");
	await lock.acquire();
	assert.equal(lock.held, true);
	lock.release();
	assert.equal(lock.held, false);
	await lock.acquire();
	assert.equal(lock.held, true);
	lock.release();
});

test("两个不同 queueName 互不阻塞", async () => {
	const a = createQueueLock("test-x");
	const b = createQueueLock("test-y");
	await a.acquire();
	const done = { v: false };
	b.acquire().then(() => {
		done.v = true;
	});
	await new Promise((r) => setTimeout(r, 500));
	assert.equal(done.v, true, "不同队列不该阻塞");
	a.release();
	b.release();
});

test("回收后校验：抢到的不是原先那个死 pid 就还回去（不夺活锁）", async () => {
	const { createQueueLock } = await import("./queue-lock.js");
	const { mkdtempSync, writeFileSync, rmSync, existsSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { spawn } = await import("node:child_process");
	const root = mkdtempSync(join(tmpdir(), "ql-aba-"));

	// 真子进程当"活锁持有者"，其启动时间就在此刻（避免被 PID 复用判定放行）
	const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},20000)"], { stdio: "ignore" });
	try {
		const live = createQueueLock("aba-demo", root);
		await new Promise((r) => setTimeout(r, 150));
		// 造一把"活锁"：内容指向真活着的子进程
		writeFileSync(join(root, "aba-demo.lock"), JSON.stringify({ pid: child.pid, ts: Date.now() }));
		const other = createQueueLock("aba-demo", root);
		// 活锁持有者还在 → 等待者必须等不到（超时会抛）
		const stolen = await other.acquire({ label: "other", timeoutMs: 900 }).then(
			() => true,
			() => false,
		);
		assert.equal(stolen, false, "活锁的持有者还活着，等待者不能抢到");
		assert.ok(existsSync(join(root, "aba-demo.lock")), "锁文件不该凭空消失（活锁还在，不许被回收）");
		other.release();
		live.release();
		// acquire 是长循环（最多 10 分钟）：测试结束时它可能还在写 tmp 文件。
		// 这里等它看到锁目录消失后自己抛超时/退出，避免污染后面的用例。
		await new Promise((r) => setTimeout(r, 400));
	} finally {
		child.kill();
		rmSync(root, { recursive: true, force: true });
	}
});
