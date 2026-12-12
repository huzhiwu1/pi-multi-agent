/**
 * 「这条传输能不能跑这个任务」的回退判据（从 sdk-attempt.ts 抽出来）。
 *
 * 为什么单独一个文件：`sdk-attempt.ts` 已顶到 450 行上限，而这段判据是纯函数
 * （输入 spawn/context/env/transport，输出"要不要退回 exec"），与子进程编排无关，
 * 放在一起只会让那个文件继续涨。
 *
 * 边界：只回答"能不能"，不做任何回退动作；真正退回 exec 由调用方执行。
 * 反直觉处见各分支注释——每条回退都对应一次实测事故，删之前先读。
 */
import type { SpawnArgs } from "../../core/types.js";

/**
 * 判据只读这三样：任务规格里的两项能力、fork 源、续跑线程。
 * 用结构化类型而不是 import `AttemptContext`：那个类型是 sdk-attempt.ts 的**局部**类型，
 * 抽出去会逼着把半个文件搬走。
 */
export interface FallbackContext {
	readonly spec: { readonly answer?: unknown; readonly maxTools?: number };
	readonly forkFrom?: string;
	readonly resume?: string;
}

/** 只有这三条"事件流"传输会走 SDK 适配层；exec 由调用方直接跑，不需要判据。 */
export type EventTransport = "sdk-codex" | "sdk-qoder" | "app-server";

export const turnStatuses = { done: "completed", failed: "failed", blocked: "skipped" } as const;

export function fallbackReason(
	spawn: SpawnArgs,
	context: FallbackContext,
	env: NodeJS.ProcessEnv,
	transport: EventTransport,
): string | undefined {
	// 只保留「SDK 真的没有等价字段」的回退；其余一律走适配器映射（见 SPEC-014 能力表）。
	// app-server 能自己 resume（且会先 thread/unsubscribe 释放 writer）；SDK 的续跑语义
	// 不保证能把答复插进原会话，仍退回 exec。早先这里一律退回 exec，结果 exec 去 resume
	// 正好撞上常驻 daemon 持有的 writer——answering 每次都 ad-store conflict（实测）。
	if (context.spec.answer && transport !== "app-server" && transport !== "sdk-qoder")
		return `${transport} cannot resume an interactive answer`;
	if (spawn.reportOnly) return `${transport} cannot enforce text-only report repair`;
	if (transport === "app-server") {
		if (context.spec.maxTools) return "app-server has no tool-call limit (exec only)";
		return undefined;
	}
	if (spawn.agent === "codex") {
		// codex-sdk 只有 startThread/resumeThread，没有 fork；也没工具调用上限。
		if (context.forkFrom || (spawn.planOnly && context.resume)) return "codex-sdk has no fork (app-server only)";
		// The profile’s choice of CLI binary must take effect even when the SDK loads.
		if (spawn.binPath || env.PI_CODEX_BIN) return "codex-sdk cannot use a custom CLI binary";
		// Transport selection must preserve the caller’s tool cap.
		if (context.spec.maxTools) return "codex-sdk has no tool-call limit (exec only)";
		return undefined;
	}
	// qoder：resume / forkSession / env / settings / extraArgs / allowedTools / maxTurns 都有对应字段，
	// 只读也能靠 allowedTools 白名单表达，所以这里没有需要回退的条件。
	return undefined;
}
