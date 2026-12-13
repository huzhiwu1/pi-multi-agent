/**
 * 底部实时视图的「焦点切换」：一枚按键 + 一条命令，共用同一个 cycle。
 *
 * 为什么单独成模块：follow-view 已经顶到 450 行上限，而这块逻辑（谁在跑、焦点游标、排障留痕）
 * 与"怎么渲染事件流"是两件事；拆开后两头都能被单测覆盖，也不再因为加一行注释就红 max-lines。
 *
 * 边界：只读 state.boardRows / state.following，渲染全部交给注入的 controller。
 * 与 follow-view 的契约：controller.stop()/follow(runDir) 负责画，本模块只决定"画谁"。
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { AGENT_DIR } from "../core/config.js";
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
	/**
	 * 每次按键先留一行痕迹——因为"按了没反应"到底是键没到 Pi、还是到了但 handler 死掉，
	 * 两者从外面看完全一样（2026-12-13 实测：用户在 iTerm2 里按 alt+w 完全无反应）。
	 * 只在 PI_CODEX_DEBUG_SHORTCUT=1 时写，不默认开（不把排障噪声留给所有人）。
	 */
	const trace = (key: string, note: string) => {
		if (process.env.PI_CODEX_DEBUG_SHORTCUT !== "1") return;
		try {
			// 写到 AGENT_DIR 而不是 runs 根：runs 根只放 run 目录，混进一个文件会让 latest/遍历类逻辑多一次误判。
			mkdirSync(join(AGENT_DIR, "logs"), { recursive: true });
			appendFileSync(join(AGENT_DIR, "logs", "shortcut-debug.log"), `${new Date().toISOString()} ${key} ${note}\n`);
		} catch {
			/* 排障日志写不进去不影响按键本身 */
		}
	};
	/**
	 * 焦点循环：**面板(overview) → run1 → run2 → … → 面板**。
	 *
	 * 为什么把"面板"当成循环里的一格（2026-12-13 用户裁决）：观察只有一个表面（底部 widget），
	 * 人要能"看某个 agent 的细节"和"看整体几个在跑"之间来回；只做单向循环就回不去了。
	 * `state.following === undefined` 就代表面板模式（board 自己重绘摘要行）。
	 */
	const cycle = async () => {
		// 顺序必须与面板一致（最新启动的排最前）：面板第二段画的就是"最新那个"的动作流，
		// 若这里按升序，第一次按 alt+w 会跳到最旧那个，人看到的是"面板显示 A、按键却聚焦 B"。
		const live = [...state.boardRows.values()].filter((row) => !row.done).sort((left, right) => right.startedAt - left.startedAt);
		const showPanel = () => {
			controller.stop(); // 停跟随 → onIdleStop 之外由这里显式清焦点，否则面板会一直让位
			state.following = undefined;
			notify(live.length ? `回到面板视图（${live.length} 个在跑）。再按一次看第一个。` : "现在没有在跑的 agent。");
		};
		if (!live.length) {
			showPanel();
			return;
		}
		const focused = state.following === undefined ? -1 : live.findIndex((row) => row.id === state.following);
		const next = focused + 1;
		if (next >= live.length) {
			showPanel();
			return;
		}
		const pick = live[next];
		state.following = pick.id;
		controller.follow(join(state.runsDir, pick.id));
		const more =
			live.length > 1
				? `（${next + 1}/${live.length}，再按一次${next + 1 === live.length ? "回到面板" : "换下一个"}）`
				: "（再按一次回到面板）";
		notify(`聚焦 ${pick.label || pick.id}${more}`);
	};
	// `alt+w` 是主绑定（终端把 Option 配成 Esc+ 时可用）。`ctrl+shift+w` 只在支持 kitty keyboard
	// protocol 的终端（kitty/wezterm/ghostty）里能被区分；传统终端把它和 ctrl+w 编成同一个 0x17，
	// 那条路是无效的——所以真正可靠的兜底是命令 `/codex focus`，不是第二个键。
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
