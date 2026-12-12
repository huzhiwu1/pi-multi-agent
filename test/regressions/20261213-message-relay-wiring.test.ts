import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createLiveSessions } from "../../extensions/multi-agent/bridge/live-sessions.js";
import { isSent, pushMessage, readMessages, type ChannelMessage } from "../../extensions/multi-agent/core/message-channel.js";
import { applyResumeNotes } from "../../extensions/multi-agent/run/orchestrator/boundary-step.js";
import { createSteeringQueue } from "../../extensions/multi-agent/run/session.js";
import { renderTimeline } from "../../extensions/multi-agent/ui/messages-view.js";
import type { TaskSpec } from "../../extensions/multi-agent/core/types.js";

function fixtureDirectory(t: { after: (cleanup: () => void) => void }): string {
	mkdirSync("/tmp/relay", { recursive: true });
	const directory = mkdtempSync("/tmp/relay/wiring-");
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	return directory;
}

function runDirectory(root: string, runId: string): string {
	const directory = join(root, runId);
	mkdirSync(directory, { recursive: true });
	return directory;
}

test("agent → Pi：消息队列直接驱动 /codex messages 时间线", (t) => {
	const root = fixtureDirectory(t);
	const runDir = runDirectory(root, "run-inbox");
	pushMessage(runDir, { id: "question-1", from: "agent", to: "lead", type: "question", body: "接口返回什么？", ts: 1 });
	assert.match(renderTimeline(runDir, { now: 1000 }).join("\n"), /问 lead ← 接口返回什么？/);
});

test("Pi → 运行中的 agent：先落队列再 steer，同 id 不重复投递", async (t) => {
	const root = fixtureDirectory(t);
	const runDir = runDirectory(root, "run-live");
	const sessions = createLiveSessions({ runsDir: root });
	const session = sessions.open("run-live", createSteeringQueue(), () => {}, { runDir });
	t.after(() => session.close());
	const received: string[] = [];
	session.attach({ send: async (text) => void received.push(text) });
	assert.equal((await sessions.sendMessage("run-live", "补一条约束")).status, "applied");
	const message = readMessages(runDir)[0];
	assert.equal(message.body, "补一条约束");
	assert.equal(isSent(runDir, message.id), true);
	assert.equal((await session.deliver(message)).method, "already-sent");
	assert.deepEqual(received, ["[消息] 补一条约束"]);
});

test("Pi → 已收工 agent：queue-only，resume 注入一次", async (t) => {
	const root = fixtureDirectory(t);
	const runDir = runDirectory(root, "run-finished");
	const sessions = createLiveSessions({ runsDir: root });
	assert.deepEqual(await sessions.sendMessage("run-finished", "续跑时检查边界"), {
		status: "queued",
		runId: "run-finished",
		method: "queue-only",
	});
	const first: TaskSpec = { task: "继续" };
	applyResumeNotes(first, undefined, runDir);
	assert.match(first.leftoverNotes?.join("\n") ?? "", /续跑时检查边界/);
	assert.equal(isSent(runDir, readMessages(runDir)[0].id), true);
	const second: TaskSpec = { task: "继续" };
	applyResumeNotes(second, undefined, runDir);
	assert.doesNotMatch(second.leftoverNotes?.join("\n") ?? "", /续跑时检查边界/);
});

test("运行中的下游收到上游 discovery，且重复 relay 不重复注入", async (t) => {
	const root = fixtureDirectory(t);
	const upstreamDir = runDirectory(root, "run-upstream");
	const downstreamDir = runDirectory(root, "run-downstream");
	const sessions = createLiveSessions({ runsDir: root });
	const upstream = sessions.open("run-upstream", createSteeringQueue(), () => {}, { runDir: upstreamDir, taskId: "upstream" });
	const downstream = sessions.open("run-downstream", createSteeringQueue(), () => {}, {
		runDir: downstreamDir,
		taskId: "downstream",
	});
	t.after(() => {
		upstream.close();
		downstream.close();
	});
	const received: string[] = [];
	let notifyReceived!: () => void;
	const delivery = new Promise<void>((resolve) => (notifyReceived = resolve));
	downstream.attach({
		send: async (text) => {
			received.push(text);
			notifyReceived();
		},
	});
	const discovery: ChannelMessage = {
		id: "discovery-1",
		from: "agent",
		to: "task-downstream",
		type: "discovery",
		body: "缓存键必须包含租户",
		ts: 1,
	};
	pushMessage(upstreamDir, discovery);
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			delivery,
			new Promise<never>((_resolve, reject) => {
				timeout = setTimeout(() => reject(new Error("运行中的下游没有收到 discovery")), 2000);
			}),
		]);
	} finally {
		if (timeout) clearTimeout(timeout);
	}
	await downstream.settle();
	assert.deepEqual(received, ["[来自上游] 缓存键必须包含租户"]);
	assert.equal(readMessages(downstreamDir)[0].id, "discovery-1");
	assert.equal(isSent(downstreamDir, "discovery-1"), true);
	assert.equal((await downstream.deliver(discovery)).method, "already-sent");
	assert.equal(received.length, 1);
});
