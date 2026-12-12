/**
 * 单次尝试的"该不该收工"判据（从 sdk-attempt.ts 抽出）。
 *
 * 为什么有两个条件而不是一个：
 *  - **上游上限**（`ceilingMs`，qoder 实测约 800s 会被 SIGTERM）：到点必须换一口气，
 *    否则拿到的是 exitCode 143 + 半份报告。所以这个条件**不能靠调大解决**。
 *  - **真空闲**（`idleMs`）：事件与心跳都不动才算卡死。用"总时长"当判据会冤杀大任务——
 *    实测 mount 那种任务跑 41 分钟一直在出事件，却因为 780s 总时长上限被砍两次、
 *    每次都要重新读上下文。
 *
 * 边界：本模块只回答"要不要 abort"，不决定 abort 之后做什么（续跑还是重派在 recovery 层）。
 * 这也是 issue #"mount 白跑两次" 的修复点：判据与处置分离，才能把处置改成"续跑"。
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
	/** 无事件的卡死阈值（毫秒）。0 = 不设。 */
	readonly idleMs: number;
	/** 最近一次活动的时间戳（毫秒）。回调式读取：事件循环里持续更新它。 */
	readonly activity: () => number;
	readonly startedAt: number;
	/** 到点时的收工动作（abort + 记原因）。由调用方决定怎么 abort。 */
	readonly onExpire: (message: string) => void;
	readonly label: string;
	/** 检查间隔（默认 5000ms）。测试传小值，别为了等 5s 的轮询把用例拖成秒级。 */
	readonly intervalMs?: number;
}): AttemptWatch {
	let timer: ReturnType<typeof setInterval> | undefined;
	const promise = new Promise<never>((_resolve, reject) => {
		if (options.ceilingMs <= 0 && options.idleMs <= 0) return;
		// 5s 一次就够：判据是"分钟级无事件"，不是秒级计时
		timer = setInterval(() => {
			const now = Date.now();
			const idleFor = now - options.activity();
			const stalled = options.idleMs > 0 && idleFor > options.idleMs;
			const ceiling = options.ceilingMs > 0 && now - options.startedAt > options.ceilingMs;
			if (!stalled && !ceiling) return;
			// 两种原因必须可区分：一个上游不让我们跑，一个我们自己判定它不动了
			const message = stalled
				? `${options.label} stalled: no events for ${Math.round(idleFor / 1000)}s`
				: `${options.label} attempt hit upstream ceiling ${Math.round(options.ceilingMs / 1000)}s`;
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
