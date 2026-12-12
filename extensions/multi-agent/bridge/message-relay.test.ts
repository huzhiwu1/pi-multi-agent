import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isSent, type ChannelMessage } from "../core/message-channel.js";
import { createSteerRelay } from "./message-relay.js";

test("steer 成功 → delivered=true 并写 .sent 标记", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "relay-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	let calls = 0;
	const relay = createSteerRelay(
		async () => {
			calls++;
			return { status: "applied" };
		},
		"run-1",
		dir,
	);
	const msg: ChannelMessage = { id: "msg-001", from: "lead", to: "agent", type: "answer", body: "是的", ts: Date.now() };
	const [first, concurrent] = await Promise.all([relay.deliver(msg), relay.deliver(msg)]);
	assert.equal(first.delivered, true);
	assert.equal(first.method, "steer");
	assert.equal(concurrent.method, "steer");
	assert.equal(calls, 1, "同 id 的并发投递只能 steer 一次");
	assert.equal(isSent(dir, msg.id), true);
	assert.equal((await relay.deliver(msg)).method, "already-sent");
	assert.equal(calls, 1, "已有 .sent 后不能再次 steer");
});

test("steer 失败 → delivered=false，消息仍在队列里（下次读得到）", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "relay2-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const relay = createSteerRelay(async () => ({ status: "dropped", reason: "no active turn" }), "run-2", dir);
	const result = await relay.deliver({ id: "msg-002", from: "lead", to: "agent", type: "answer", body: "x", ts: Date.now() });
	assert.equal(result.delivered, false);
});
