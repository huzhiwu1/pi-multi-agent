/**
 * 路由边界（契约变更 2026-12-13）：**斜杠命令不再派发任何东西**。
 *
 * 用户原话："用这个扩展就是不想自己给其他 agent 派任务"——所以 `/codex <任意文字>`
 * （包括曾经长得像命令的名字、也包括真正的任务描述）都只给提示，不派发；
 * 派发统一由 Pi 的 `delegate` 工具完成。旧用例锁的是"保留字不许派发、真任务照常派发"，
 * 新契约把两者都收敛成"一律不派发"。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createCommandRouter } from "./command-router.js";

function setup() {
	const router = createCommandRouter();
	const calls: string[] = [];
	const registered: { name: string; handler: (input: string, ctx: unknown) => Promise<unknown> }[] = [];
	router.register(
		{
			registerCommand: (name: string, command: { handler: (input: string, ctx: unknown) => Promise<unknown> }) =>
				registered.push({ name, handler: command.handler }),
		} as never,
		async (input: string) => {
			calls.push(`dispatch:${input}`);
		},
		async (input: string) => {
			calls.push(`dispatch-qoder:${input}`);
		},
	);
	const handler = registered.find((item) => item.name === "codex")?.handler;
	assert.ok(handler);
	const ctx = { ui: { notify: (message: string) => calls.push(`notify:${String(message).slice(0, 20)}`) } };
	return { calls, handler: handler!, ctx };
}

test("保留字即使未注册也不许派发（一次误派发就是白烧额度）", async () => {
	const { calls, handler, ctx } = setup();
	await handler("orchestration", ctx);
	assert.deepEqual(
		calls.filter((call) => call.startsWith("dispatch")),
		[],
		"不许派发",
	);
	assert.ok(
		calls.some((call) => call.startsWith("notify")),
		"要给出可读提示（否则用户以为命令没反应）",
	);
});

test("反向（新契约）：任务描述也不许从斜杠命令派发，只提示去找 Pi", async () => {
	const { calls, handler, ctx } = setup();
	await handler("修一下 README 的错别字", ctx);
	assert.deepEqual(
		calls.filter((call) => call.startsWith("dispatch")),
		[],
		"派发只走 delegate 工具",
	);
	assert.ok(
		calls.some((call) => call.startsWith("notify")),
		"要给可读提示",
	);
});

test("已注册的子命令优先于派发", async () => {
	const router = createCommandRouter();
	const calls: string[] = [];
	const registered: { name: string; handler: (input: string, ctx: unknown) => Promise<unknown> }[] = [];
	router.codex.addCommand("orchestration", {
		description: "状态",
		handler: async (args: string) => {
			calls.push(`sub:${args}`);
		},
	} as never);
	router.register(
		{
			registerCommand: (name: string, command: { handler: (input: string, ctx: unknown) => Promise<unknown> }) =>
				registered.push({ name, handler: command.handler }),
		} as never,
		async (input: string) => {
			calls.push(`dispatch:${input}`);
		},
		async (input: string) => {
			calls.push(`dispatch-qoder:${input}`);
		},
	);
	const handler = registered.find((item) => item.name === "codex")!.handler;
	await handler("orchestration", { ui: { notify: () => {} } });
	assert.deepEqual(calls, ["sub:"], "注册成功时必须走子命令");
});
