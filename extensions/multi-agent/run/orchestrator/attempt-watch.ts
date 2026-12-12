/**
 * 单次尝试的上游时长上限（从 sdk-attempt.ts 抽出）。
 *
 * qoder 实测约 800s 会被 SIGTERM：到点必须换一口气，否则拿到 exitCode 143 + 半份报告。
 * 这个条件不能靠调大解决；但也不能把 1800s 的无活动阈值留在这里——它大于 780s 单次上限，
 * 永远触发不到。跨 attempt 无活动判定由 continuation.ts 在续跑前统一执行。
 *
 * 边界：本模块只回答"单次 attempt 是否到上限"，不决定之后续跑还是重派（recovery 层负责）。
 */
export interface AttemptWatch {
	/** 该收工时 reject（上抛 reason），否则永不 settle。 */
	readonly promise: Promise<never>;
	/** 收工清理：**必须**在 finally 里调用，否则定时器会被 unref 之外的引用留住。 */
	dispose(): void;
}

export function createAttemptWatch(options: {
	/** 上游上限（毫秒）。0 = 不设。 */
	readonly ceilingMs: number;
	readonly startedAt: number;
	/** 到点时的收工动作（abort + 记原因）。由调用方决定怎么 abort。 */
	readonly onExpire: (message: string) => void;
	readonly label: string;
	/** 检查间隔（默认 5000ms）。测试传小值，别为了等 5s 的轮询把用例拖成秒级。 */
	readonly intervalMs?: number;
}): AttemptWatch {
	let timer: ReturnType<typeof setInterval> | undefined;
	const promise = new Promise<never>((_resolve, reject) => {
		if (options.ceilingMs <= 0) return;
		// 5s 一次就够：判据是分钟级的上游上限，不是秒级计时。
		timer = setInterval(() => {
			if (Date.now() - options.startedAt <= options.ceilingMs) return;
			const message = `${options.label} attempt hit upstream ceiling ${Math.round(options.ceilingMs / 1000)}s`;
			options.onExpire(message);
			reject(new Error(message));
		}, options.intervalMs ?? 5_000);
		timer.unref?.();
	});
	// 没有上抛时也要能安静退出：消费方用 Promise.race，未 settle 的分支不能变成未处理拒绝
	void promise.catch(() => undefined);
	return {
		promise,
		dispose() {
			if (timer) clearInterval(timer);
			timer = undefined;
		},
	};
}
