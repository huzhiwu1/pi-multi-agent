/**
 * exec 传输 adapter：包装现有的 bridge/runner.ts 子进程管理。
 *
 * 不重新实现 spawn 逻辑——现有的 runner.ts 已经解决了信号安全、超时、
 * stdout/stderr 解析和退出码判定。adapter 只做类型适配：
 * 把 `runCodex(spawn) → RunResult` 包装成 `execute(params) → RunHandle`。
 *
 * exec 是三种传输里唯一**无状态**的：不池化、不复用、不常驻。
 * 因为是一次性的，预检最严格（creates 存在性、prompt 字符限），
 * 而 app-server 和 sdk-qoder 近乎不做预检（常驻可以随时修正）。
 */
import type { RunHandle, RunEvent, AttemptParams, TransportAdapter } from "./types.js";
import type { RunResult } from "../../core/types.js";

export function createExecAdapter(
	/** 现有的 exec 派发函数（来自 orchestrator 的 runCodex） */
	runCodex: (spawn: import("../../core/types.js").SpawnArgs) => Promise<RunResult>,
): TransportAdapter {
	return {
		canDetach: false,
		canSteer: false,
		canResume: false,

		async execute(params: AttemptParams): Promise<RunHandle> {
			const { spawn } = params;
			const runId = spawn.label ?? `exec-${Date.now()}`;

			// 调现有函数：它已经处理了 spawn、stdin、超时、信号清理
			const result: RunResult = await runCodex(spawn);

			// 把一次性结果转换成异步迭代器（exec 没有流，结果已经完整）
			const events: RunEvent[] = [];
			const st = result.status as "completed" | "failed" | "blocked" | "partial" | "awaiting" | "stalled" | "running";
			if (st) events.push({ kind: "status", status: st });
			if (result.lastMessage) events.push({ kind: "output", text: result.lastMessage });
			events.push({ kind: "done", result: { ...result, id: runId } });

			return {
				meta: { runId, warm: false },
				stream: (async function* () {
					for (const e of events) yield e;
				})(),
				async close() {
					// exec 子进程生命周期由 runCodex 管理，close 是幂等的
				},
			};
		},
	};
}
