/**
 * `/codex board` —— 按需打开 agent 实时面板。
 *
 * 为什么需要这个入口：面板（`ui/board.ts`）由事件驱动，只在**有任务在跑**时重绘，
 * 完成行 8 秒后自动消失。于是"现在谁在跑、花了多少、卡没卡"这件事，用户没有"随时看一眼"的入口——
 * 装了扩展的人根本不知道有这个面板（实测反馈：以为没做）。Pi 的 subagent 面板是可随时呼出的，
 * 这里补的是**入口**，不是渲染（渲染与 widget 同一份 `boardLines`，不会漂）。
 *
 * 边界：只读内存里的 boardRows，不读盘、不改任务状态；没有 widget 面（json/print 模式）时只给文字。
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ExtensionState } from "../core/types.js";
import { boardLines } from "./board.js";
import type { CommandRegistrar } from "./command-router.js";

export function registerBoardCommand(router: CommandRegistrar, state: ExtensionState): void {
	let uiCtx: ExtensionContext | undefined;
	router.addCommand("board", {
		description: "打开/收起 agent 实时面板（账户 · 模型 · 任务 · 时长 · 工具数）：/codex board [off]",
		handler: async (args, ctx) => {
			uiCtx = ctx;
			state.uiCtx = ctx;
			const want = (args ?? "").trim();
			if (want === "off") {
				try {
					uiCtx.ui.setWidget("agents", undefined);
				} catch {
					/* ctx 失效时收起失败无需处理 */
				}
				return ctx.ui.notify("已收起面板（下次派发仍会自动出现）", "info");
			}
			const rows = [...state.boardRows.values()];
			const running = rows.filter((row) => !row.done).length;
			if (!rows.length)
				return ctx.ui.notify(
					"现在没有在跑的 agent。派发后这里显示：账户 · 模型/强度 · 任务 · 时长 · 工具数 · 动作；完成行保留 8 秒。",
					"info",
				);
			try {
				ctx.ui.setWidget("agents", boardLines(rows), { placement: "belowEditor" });
			} catch {
				/* 非 TUI 模式下没有 widget 面：下面的文字摘要仍然有用 */
			}
			const text = boardLines(rows).join("\n");
			ctx.ui.notify(`面板 ${rows.length} 行（${running} 个在跑）\n${text}`, "info");
		},
	});
}
