import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLiveSessions } from "../bridge/live-sessions.js";
import { createExtensionState } from "../app/state.js";
import { createSteeringQueue } from "../run/session.js";
import { createCommandRouter } from "./command-router.js";
import { registerSteerCommand } from "./steer-command.js";

test("codex-steer reports a terminal run as dropped with a reason and resume guidance", async () => {
	const registry = createLiveSessions();
	const queue = createSteeringQueue();
	registry.open("finished-run", queue, () => assert.fail("unexpected terminal delivery")).close();
	let command: Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
	const router = createCommandRouter();
	registerSteerCommand(router.codex, registry);
	const unexpectedDispatch = async () => assert.fail("steering should not dispatch tasks");
	router.register(
		{
			registerCommand(name, options) {
				if (name === "codex") command = options;
			},
		},
		unexpectedDispatch,
		unexpectedDispatch,
	);

	const notifications: { text: string; level: string }[] = [];
	assert.ok(command);
	await command.handler("steer finished-run 继续核对", {
		ui: { notify: (text: string, level: string) => notifications.push({ text, level }) },
	} as unknown as Parameters<typeof command.handler>[1]);
	assert.equal(queue.pending(), 0);
	assert.equal(notifications.length, 1);
	assert.equal(notifications[0].level, "warning");
	assert.match(notifications[0].text, /finished-run dropped：run 已终态.*\/codex log.*resume/);
});

test("codex-steer records accepted delivery with the current tool baseline", async () => {
	const state = createExtensionState(undefined, {});
	state.boardRows.set("protocol:run-live", { tools: 7 } as never);
	const observed: [string, string, number | undefined][] = [];
	state.bridgeEvents = {
		steer: (runId: string, text: string, tools?: number) => {
			observed.push([runId, text, tools]);
			return true;
		},
	} as never;
	const liveSessions = { sendMessage: async () => ({ status: "applied", runId: "run-live", method: "steer" }) };
	const router = createCommandRouter();
	registerSteerCommand(router.codex, liveSessions as never, state);
	let command: Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
	const unexpectedDispatch = async () => assert.fail("steering should not dispatch tasks");
	router.register(
		{
			registerCommand(name, options) {
				if (name === "codex") command = options;
			},
		},
		unexpectedDispatch,
		unexpectedDispatch,
	);
	assert.ok(command);
	await command.handler("steer run-live 保留现有改动", {
		ui: { notify: () => {} },
	} as unknown as Parameters<typeof command.handler>[1]);
	assert.deepEqual(observed, [["run-live", "保留现有改动", 7]]);
});
