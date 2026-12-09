import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createExtensionState } from "./multi-agent/app/state.js";
import { registerTools } from "./multi-agent/ui/tools.js";
import { registerCommands } from "./multi-agent/ui/commands.js";
import { registerEvents } from "./multi-agent/ui/events.js";
import { registerPrompts } from "./multi-agent/ui/prompts.js";
import { shutdownAll } from "./multi-agent/bridge/sdk-qoder.js";

/** Pi entry: one state container, registration in dependency order. */
export default function (pi: ExtensionAPI) {
	const state = createExtensionState();
	registerTools(pi, state);
	registerCommands(pi, state);
	registerEvents(pi, state);
	registerPrompts(pi, state);
	// 正常退出/会话切换时收掉 qoder SDK 的 daemon：以前只在代码路径里关，
	// Pi 被 Ctrl-C / 终端关闭 / 整机内存压力带走时不会执行，daemon 就变成孤儿一直吃内存（实测攒到 15 个 ≈3.7GB）。
	pi.on("session_shutdown", async () => {
		await shutdownAll().catch(() => {});
	});
}
