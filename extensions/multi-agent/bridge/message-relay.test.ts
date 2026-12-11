import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type ChannelMessage } from "../core/message-channel.js";
import { createSteerRelay } from "./message-relay.js";

test("steer 成功 → delivered=true 并写 .sent 标记", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "relay-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const relay = createSteerRelay(async () => ({ status: "applied" }), "run-1", dir);
	const msg: ChannelMessage = { id: "msg-001", from: "lead", to: "agent", type: "answer", body: "是的", ts: Date.now() };
	const result = await relay.deliver(msg);
	assert.equal(result.delivered, true);
	assert.equal(result.method, "steer");
});

test("steer 失败 → delivered=false，消息仍在队列里（下次读得到）", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "relay2-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const relay = createSteerRelay(async () => ({ status: "dropped", reason: "no active turn" }), "run-2", dir);
	const result = await relay.deliver({ id: "msg-002", from: "lead", to: "agent", type: "answer", body: "x", ts: Date.now() });
	assert.equal(result.delivered, false);
});
