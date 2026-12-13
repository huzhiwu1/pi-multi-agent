/**
 * 底部实时视图的「焦点切换」：一枚按键 + 一条命令，共用同一个 cycle。
 *
 * 为什么单独成模块：follow-view 已经顶到 450 行上限，而这块逻辑（谁在跑、焦点游标、排障留痕）
 * 与"怎么渲染事件流"是两件事；拆开后两头都能被单测覆盖，也不再因为加一行注释就红 max-lines。
 *
 * 边界：只读 state.boardRows / state.following，渲染全部交给注入的 controller。
 * 与 follow-view 的契约：controller.stop()/follow(runDir) 负责画，本模块只决定"画谁"。
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ExtensionState } from "../core/types.js";
import type { FollowController } from "./follow-view.js";

/**
 * 键盘聚焦：`alt+w` 在**正在跑的 agent 之间循环**，底部 widget 随之切到那个 run 的事件流。
 *
 * 产品判断（2026-12-13 用户反馈"看别的 agent 要一直往上翻"）：观察实时状态不该靠敲命令，
 * 也不该靠"往对话里追加卡片"（条目是静态的，追加就是刷屏）。唯一能就地更新的表面是底部 widget，
 * 所以入口应当是一枚**按键**：按一下换一个 agent，再按一下换下一个，看完按 `alt+w`（只剩一个时）收起。
 */
export function registerWatchFocus(
	pi: ExtensionAPI,
	controller: FollowController,
	state: ExtensionState,
	notify: (text: string) => void = () => {},
): () => Promise<void> {
	let cursor = 0;
	/**
	 * 每次按键先留一行痕迹——因为"按了没反应"到底是键没到 Pi、还是到了但 handler 死掉，
	 * 两者从外面看完全一样（2026-12-13 实测：用户在 iTerm2 里按 alt+w 完全无反应）。
	 * 只在 PI_CODEX_DEBUG_SHORTCUT=1 时写，不默认开（不把排障噪声留给所有人）。
	 */
	const trace = (key: string, note: string) => {
		if (process.env.PI_CODEX_DEBUG_SHORTCUT !== "1") return;
		try {
			appendFileSync(join(state.runsDir, "shortcut-debug.log"), `${new Date().toISOString()} ${key} ${note}\n`);
		} catch {
			/* 排障日志写不进去不影响按键本身 */
		}
	};
	const cycle = async () => {
		// 候选 = 内存里在跑的 run（看板数据的同一来源），按启动时间排序，聚焦顺序稳定。
		const live = [...state.boardRows.values()].filter((row) => !row.done).sort((left, right) => left.startedAt - right.startedAt);
		if (!live.length) {
			// 静默收起会让人以为"按键坏了"（2026-12-13 用户实测反馈）：必须始终给一句回话。
			controller.stop();
			state.following = undefined;
			notify("现在没有在跑的 agent。派发后底部会自动出现；再按一次切换焦点。");
			return;
		}
		const pick = live[cursor % live.length];
		// 只有一个在跑、且已经在跟它 → 这一次按键是"收起"（注释与产品口径都这么写，
		// 之前实现只会重复聚焦同一个，人只能等 30s 空闲超时或敲 /codex watch off 才能回面板）。
		if (live.length === 1 && state.following === pick.id) {
			controller.stop();
			state.following = undefined;
			notify("已收起跟随，底部交还给面板。再按一次重新聚焦。");
			return;
		}
		cursor = (cursor + 1) % live.length;
		state.following = pick.id;
		controller.follow(join(state.runsDir, pick.id));
		// 序号报"当前焦点是第几个"：cursor 已经前进过一格，所以用 (cursor-1) 回到刚选中的位置。
		const position = ((cursor - 1 + live.length) % live.length) + 1;
		const more = live.length > 1 ? `（${position}/${live.length}，再按一次换下一个）` : "（再按一次收起）";
		notify(`聚焦 ${pick.label || pick.id}${more}`);
	};
	// 两个绑定：`alt+w` 在部分终端/复用器里会被吞掉（与 alt+q 同一类问题），`ctrl+shift+w` 是兜底。
	// 注意：传统终端根本分不出 ctrl+shift+w 与 ctrl+w（都是 0x17），所以这条兜底在 iTerm2/Terminal 上
	// 实际无效，真正可靠的入口是命令侧 `/codex focus`（见 registerFollowCommand）。
	for (const key of ["alt+w", "ctrl+shift+w"] as const) {
		pi.registerShortcut(key, {
			description: "在正在跑的 agent 之间切换实时视图（再按一次换下一个）",
			handler: () => {
				trace(key, "fired");
				return cycle();
			},
		});
	}
	return cycle;
}
