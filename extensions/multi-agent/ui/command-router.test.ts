import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { createCommandRouter } from "./command-router.js";

test("command namespaces route help, subcommands and free-form tasks", async () => {
	const router = createCommandRouter();
	const registrations = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
	const notices: string[] = [];
	const calls: string[] = [];
	const ctx = { ui: { notify: (message: string) => notices.push(message) } } as unknown as ExtensionCommandContext;
	router.agent.addCommand("setup", {
		description: "配置",
		handler: async (args) => {
			calls.push(args);
		},
	});
	router.codex.addCommand("steer", {
		description: "追加指示",
		handler: async (args) => {
			calls.push(args);
		},
	});
	router.register(
		{
			registerCommand(name, options) {
				registrations.set(name, options);
			},
		},
		async (args) => {
			calls.push(`codex ${args}`);
		},
		async (args) => {
			calls.push(`qoder ${args}`);
		},
	);

	// 命名空间入口 + 扁平别名共存：用户输入 `/codex-` 能直接看到具体命令，
	// `/codex jobs` 也能用；两边共用 handler。
	assert.ok(["agent", "codex", "qoder"].every((name) => registrations.has(name)));
	assert.ok(registrations.has("agent-setup") && registrations.has("codex-steer"));
	assert.ok([...registrations.values()].every(({ description }) => description));
	await registrations.get("agent")!.handler("", ctx);
	await registrations.get("agent")!.handler("unknown", ctx);
	await registrations.get("codex")!.handler("answer", ctx);
	assert.deepEqual(notices, [
		"/agent 子命令\n  /agent setup — 配置",
		"未知子命令 unknown，可用：setup",
		"未知子命令 answer，可用：steer",
	]);

	await registrations.get("agent")!.handler("setup --check", ctx);
	await registrations.get("codex")!.handler('steer latest "保持  空格"\n下一行', ctx);
	await registrations.get("codex")!.handler("review this --read", ctx);
	await registrations.get("qoder")!.handler("steer is free-form here", ctx);
	assert.deepEqual(calls, ["--check", 'latest "保持  空格"\n下一行', "codex review this --read", "qoder steer is free-form here"]);
});
