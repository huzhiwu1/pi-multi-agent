/**
 * `/agent-parallel`：本会话最多同时调用几个外部 agent。
 *
 * 为什么拆出来：agent-commands.ts 已到 450 行硬上限；这条命令只跟调度器打交道，
 * 和"账户/模型/传输"那批命令没有共享状态，拆开反而更好测。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ExtensionState } from "../core/types.js";
import { getMaxParallel, setMaxParallel } from "../core/config.js";

/** 会话级并发上限：这个 Pi 会话最多同时调用几个外部 agent（与账户额度、跨进程锁无关）。 */
export function registerParallelCommand(pi: ExtensionAPI, state: ExtensionState) {
	pi.registerCommand("agent-parallel", {
		description: "查看/设置本会话并发上限：/agent-parallel [n]（默认 4，范围 1-16）",
		handler: async (args, ctx) => {
			const raw = (args ?? "").trim();
			if (!raw) {
				const snap = state.scheduler?.snapshot?.();
				const running = snap ? snap.active : state.jobs.size;
				return ctx.ui.notify(
					`并发上限 ${getMaxParallel()}（当前运行 ${running}${snap ? ` / 排队 ${snap.queued}` : ""}）\n` +
						"这是**本会话**的并发数，不是账户额度；跨进程仓库锁是另一件事（默认关）。",
					"info",
				);
			}
			const n = Number(raw);
			if (!Number.isFinite(n) || n < 1) return ctx.ui.notify("用法：/agent-parallel <1-16>", "warning");
			const applied = setMaxParallel(n);
			state.scheduler?.setMaxParallel?.(applied);
			ctx.ui.notify(`并发上限已改为 ${applied}（本会话生效，重启回到默认）`, "info");
		},
	});
}
