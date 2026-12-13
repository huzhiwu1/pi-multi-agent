/**
 * `/codex board` 的**产品契约**：它是明细快照，不是"再看一遍底部那行"。
 *
 * 用户当面指出过重复（面板 + 页脚已经回答"谁在跑、多久"），所以这里锁的是三条差异化：
 * 1. 完成行不消失（widget 里 8 秒就没了，收尾那一刻最需要）；
 * 2. 带 runId（可直接 `/codex follow`）与成本（回答"钱花在哪"）；
 * 3. 不动 bottom widget（避免又刷一遍同样的行）。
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
	return { state, widgets, notices, ctx, run: async (args = "") => commands.get("board")!.handler(args, ctx) };
}

test("空看板：说清这个命令能看到什么（不是空白）", async () => {
	const h = harness();
	await h.run();
	assert.match(h.notices.join("\n"), /没有 agent 记录/);
	assert.match(h.notices.join("\n"), /runId/, "要告诉用户这里能看到 runId/成本");
});

test("明细包含 runId / 成本 / 完成行（这三样是 widget 给不了的）", async () => {
	const h = harness();
	h.state.board.boardAdd("mxm0ugn1-state-machine", "qoder", "state-machine");
	h.state.board.boardDone("mxm0ugn1-state-machine", "completed", 12_000, {
		tokens: { input: 120_000, cached: 0, output: 3_000, reasoning: 0 },
		credits: 42,
		attempts: 1,
	});
	await h.run();
	const text = h.notices.join("\n").replace(ANSI, "");
	assert.match(text, /mxm0ugn1-state-machine/, "要带 runId（可直接 follow）");
	assert.match(text, /12s/, "要带耗时");
	assert.match(text, /42 cr/, "要带成本");
	assert.match(text, /✓/, "完成行必须在这里可见（widget 里 8 秒就没了）");
	assert.equal(h.widgets.length, 0, "不许再动 bottom widget（那才是重复的来源）");
});

test("失败行要写出终态名，不能只有一个叉", async () => {
	const h = harness();
	h.state.board.boardAdd("r-fail", "codex", "改配置");
	h.state.board.boardDone("r-fail", "timeout", 60_000);
	await h.run();
	assert.match(h.notices.join("\n").replace(ANSI, ""), /timeout/);
});
