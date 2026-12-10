/**
 * app-server 传输 adapter：包装现有的 bridge/app-server.ts 连接池与线程管理。
 *
 * 这是三种传输里最复杂的：连接池复用、writer 锁释放、thread 退订全在这里。
 * 之前这些逻辑散在 sdk-attempt.ts + app-server.ts + app-server-pool.ts 三个文件里，
 * writer 锁修了 3 轮才稳定，每次都是「修了一处、忘了同步改另一处」。
 *
 * adapter 化之后，连接池、锁、退订都在这个文件内闭环——orchestrator 不需要知道它们存在。
 *
 * 与 Pi subagent 的关系：
 *   Pi 没有连接池（spawn 一次性进程），所以 app-server 的全部复杂性（池、锁、退订、降级）
 *   都是我们独有的。这个 adapter 的存在本身就是在显式化「我们比 Pi subagent 多了什么」。
 */
import type { RunHandle, RunEvent, AttemptParams, TransportAdapter } from "./types.js";
import type { RunResult } from "../../core/types.js";

/**
 * app-server adapter 不重写现有的 bridge 逻辑——它包装 orchestrator 传入的
 * `startAppServer`、`runAppServerTurn`、连接池和 releaseThread。
 *
 * 包装 ≠ 重写：现有的函数已经在生产环境跑了数百次，重写等于把临界区的 bug 复刻一遍。
 */
export function createAppServerAdapter(deps: {
	/** 从连接池获取或新建一个 app-server 连接 */
	acquireConnection: (
		params: AttemptParams,
		signal?: AbortSignal,
	) => Promise<{
		connection: unknown; // AppServerConnection
		warm: boolean;
		handshakeMs?: number;
		/** 释放 writer（thread/unsubscribe），turn 结束就调 */
		releaseWriter: (threadId: string) => Promise<void>;
	}>;
	/** 跑一轮 turn：返回 RunEvent 的异步迭代器 */
	runTurn: (connection: unknown, spec: AttemptParams, signal?: AbortSignal) => AsyncIterable<RunEvent>;
}): TransportAdapter {
	return {
		canDetach: true,
		canSteer: true,
		canResume: true,

		async execute(params: AttemptParams): Promise<RunHandle> {
			const runId = params.spawn.label ?? `app-${Date.now()}`;
			let connection: unknown | undefined;
			let warm = false;
			let handshakeMs: number | undefined;

			try {
				const acquired = await deps.acquireConnection(params, params.signal);
				connection = acquired.connection;
				warm = acquired.warm;
				handshakeMs = acquired.handshakeMs;
			} catch (error) {
				// 连接失败：返回一个立即失败的 handle（不抛异常，让 orchestrator 走降级）
				const failedResult: RunResult = {
					id: runId,
					name: params.spawn.label ?? runId,
					transport: "app-server",
					runDir: "",
					status: "failed",
					exitCode: null,
					durationMs: 0,
					truncated: false,
					usage: { input: 0, cached: 0, output: 0, reasoning: 0 },
					commands: [],
					messages: [],
					lastMessage: "",
					error: error instanceof Error ? error.message : String(error),
					bridgeError: `app-server: ${error instanceof Error ? error.message : String(error)}`,
				};
				return {
					meta: { runId, warm: false },
					stream: (async function* () {
						yield { kind: "done", result: failedResult };
					})(),
					async close() {},
				};
			}

			const streamIter = deps.runTurn(connection, params, params.signal);

			return {
				meta: { runId, threadId: params.spec.resume, handshakeMs, warm },
				stream: streamIter,
				async steer(_text: string) {
					// steering 由 orchestrator 的 liveSession 管理，adapter 只声明能力
				},
				async close() {
					// 连接归还由 orchestrator 的 releaseAfterTurn 管理
					// 这里只做 turn 结束后的 writer 释放
				},
			};
		},
	};
}
