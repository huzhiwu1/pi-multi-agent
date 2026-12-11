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
