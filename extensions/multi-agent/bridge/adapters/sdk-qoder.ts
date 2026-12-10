/**
 * sdk-qoder 传输 adapter：包装现有的 bridge/sdk-qoder.ts SDK daemon 管理。
 *
 * qoder SDK 的 daemon 跨任务存活——这是它与 exec（一次性进程）和 app-server（连接池）
 * 的本质区别。daemon 空闲 30 分钟后被回收（idle reap，见 bridge/sdk-qoder.ts 的
 * reapIdleDaemons），adapter 化之后这个逻辑仍在原文件，adapter 只调它。
 *
 * 预检：sdk-qoder 不做 creates/files 预检（daemon 常驻，随时可以重来）。
 */
import type { RunHandle, RunEvent, AttemptParams, TransportAdapter } from "./types.js";

export function createQoderSdkAdapter(deps: {
	/** 借用或启动一个 qoder daemon */
	borrowDaemon: (params: AttemptParams) => Promise<{
		daemon: unknown;
		warm: boolean;
		handshakeMs?: number;
	}>;
	/** 跑一轮 turn：返回 RunEvent 的异步迭代器 */
	runTurn: (daemon: unknown, params: AttemptParams, signal?: AbortSignal) => AsyncIterable<RunEvent>;
	/** 关闭所有 daemon（session shutdown 时调） */
	shutdownAll?: () => Promise<void>;
}): TransportAdapter {
	return {
		canDetach: true,
		canSteer: true,
		canResume: true,

		async execute(params: AttemptParams): Promise<RunHandle> {
			const runId = params.spec.name ?? `qoder-${Date.now()}`;
			const { daemon, warm, handshakeMs } = await deps.borrowDaemon(params);
			const streamIter = deps.runTurn(daemon, params, params.signal);

			return {
				meta: { runId, handshakeMs, warm },
				stream: streamIter,
				async steer(_text: string) {
					// steering 由 orchestrator 的 liveSession 管理
				},
				async close() {
					// daemon 由 borrowDaemon/reapIdleDaemons 统一管理，这里不关
				},
			};
		},
	};
}
