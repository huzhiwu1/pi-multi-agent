/**
 * RunResult 的"合成结果"构造器：不跑任何东西也能交出一条可消费的结果。
 *
 * 为什么放在 core：这两条结果**只有数据、没有 IO、没有编排**，但历史上被 run 层持有，
 * 于是 `core/reconcile-runs` 与 `store/job-snapshots` 为了拿一条失败结果反向依赖 `run/report`，
 * 打破了"core/store 不依赖上层"的分层（见 docs/ARCH-MAP.md 的反向依赖清单）。
 *
 * 契约：id 为 "n/a" 表示"没有对应的真实 run"；`error` 字段承载原因
 * （`lastMessage` 留空——正文是模型产出的，合成结果里不该有）。调用方拿它当普通 RunResult 用。
 */
import type { RunResult, Status } from "./types.js";

/** 跳过/未执行的占位结果：参数校验不过、DAG 前置失败等，根本没启动进程。 */
export function skipResult(name: string, error: string): RunResult {
	return {
		id: "n/a",
		name,
		status: "skipped" as Status,
		exitCode: null,
		durationMs: 0,
		usage: { input: 0, cached: 0, output: 0, reasoning: 0 },
		commands: [],
		messages: [],
		lastMessage: "",
		error,
		runDir: "",
		truncated: false,
	};
}

/**
 * 进程级异常的结果：runner 抛错、owner 进程消失、作业中断这类"根本没机会产出结果"的场景。
 * 调用与回复必须成对——没有它，作业会以"失败但没有结果"落盘，UI 上就成了"没人跑、却一直显示在收尾"。
 */
export function syntheticFailure(name: string, error: string): RunResult {
	return { ...skipResult(name, error), status: "failed" as Status };
}
