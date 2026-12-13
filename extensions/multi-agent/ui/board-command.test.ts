/**
 * `/codex board` 的入口语义（B4 之后补的"随时看一眼"入口）。
 *
 * 为什么要测这个命令：面板本身由事件驱动，只有派发时才会出现；命令是唯一"随时呼出"的入口，
 * 它一旦坏了，用户就再也看不到面板（实测反馈过"以为没做这个面板"）。
 * 断言只看三件事：空看板给可读的引导、有行时与 widget 同一份渲染、off 真的收起。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerBoardCommand } from "./board-command.js";
import { createExtensionState } from "../app/state.js";

// eslint-disable-next-line no-control-regex -- ANSI 转义以控制字符开头，无法回避
const ANSI = /\u001B\[[0-9;]*m/gu;

function harness() {
	const state = createExtensionState();
	const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<unknown> }>();
	registerBoardCommand(
		{
			addCommand: (name: string, command: { handler: (args: string, ctx: ExtensionContext) => Promise<unknown> }) =>
				commands.set(name, command),
		} as never,
		state,
	);
	const widgets: unknown[][] = [];
	const notices: string[] = [];
	const ctx = {
		ui: {
			setWidget: (...args: unknown[]) => widgets.push(args),
			notify: (text: string) => notices.push(text),
		},
	} as unknown as ExtensionContext;
	return { state, commands, widgets, notices, ctx, run: (args = "") => commands.get("board")!.handler(args, ctx) };
}

test("空看板：给一句能指导动作的话，而不是空白面板", async () => {
	const h = harness();
	await h.run();
	assert.equal(h.widgets.length, 0, "没东西可画时不要挂一个空 widget");
	assert.match(h.notices.join("\n"), /没有在跑的 agent/);
	assert.match(h.notices.join("\n"), /派发后这里显示/, "要告诉用户这块东西长什么样");
});

test("有行时：widget 与通知用同一份渲染（不会漂）", async () => {
	const h = harness();
	h.state.board.boardAdd("run-1", "qoder", "修按钮");
	await h.run();
	const [key, lines, options] = h.widgets.at(-1)! as [string, string[], { placement: string }];
	assert.equal(key, "agents");
	assert.equal(options.placement, "belowEditor");
	assert.match(String(lines[0]).replace(ANSI, ""), /agents 1 个在跑/);
	assert.match(h.notices.join("\n"), /面板 1 行（1 个在跑）/);
});

test("off：真的把 widget 收起", async () => {
	const h = harness();
	h.state.board.boardAdd("run-1", "codex", "跑测试");
	await h.run("off");
	assert.deepEqual(h.widgets.at(-1), ["agents", undefined]);
});
