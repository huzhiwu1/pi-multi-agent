import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLiveSessions } from "../bridge/live-sessions.js";
import { createSteeringQueue } from "../run/session.js";
import { registerSteerCommand } from "./steer-command.js";

test("codex-steer reports a terminal run as dropped with a reason and resume guidance", async () => {
	const registry = createLiveSessions();
	const queue = createSteeringQueue();
	registry.open("finished-run", queue, () => assert.fail("unexpected terminal delivery")).close();
	let command: Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
	registerSteerCommand(
		{
			registerCommand(name, options) {
				assert.equal(name, "codex-steer");
				command = options;
			},
		} satisfies Pick<ExtensionAPI, "registerCommand"> as ExtensionAPI,
		registry,
	);

	const notifications: { text: string; level: string }[] = [];
	assert.ok(command);
	await command.handler("finished-run 继续核对", {
		ui: { notify: (text: string, level: string) => notifications.push({ text, level }) },
	} as unknown as Parameters<typeof command.handler>[1]);
	assert.equal(queue.pending(), 0);
	assert.equal(notifications.length, 1);
	assert.equal(notifications[0].level, "warning");
	assert.match(notifications[0].text, /finished-run dropped：run 已终态.*\/codex-log.*resume/);
});
