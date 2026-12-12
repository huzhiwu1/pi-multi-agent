/**
 * 路由的安全边界：**保留字永远不许落到派发路径**。
 *
 * 现场事故：`/codex orchestration` 没被识别成子命令时落到了派发，起了一个付费 agent
 * 去"执行 orchestration"（它去列文件、跑 --version）。一次误派发 = 白烧额度 + 用户困惑。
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

test("正向：真正的任务描述仍然派发（不能把用户的任务拦掉）", async () => {
	const { calls, handler, ctx } = setup();
	await handler("修一下 README 的错别字", ctx);
	assert.deepEqual(calls, ["dispatch:修一下 README 的错别字"]);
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
