/**
 * 完成通知的合批窗口：短时间内多条「作业结束」合成一条消息，只唤醒一次。
 *
 * 为什么需要（对标上游 `@tintinweb/pi-subagents` 的 `completion-outbox.ts` / `group-join.ts`）：
 * 我们目前是"一个 job 一条消息"——用户连派三个 detach 作业，它们在几秒内先后收工，
 * 就是三次 `sendMessage`、三轮唤醒、三份报告各占一轮上下文。合批把这段噪音压成一条。
 *
 * 与上游的差别（**不能照抄**）：上游挂在 `pi.on("turn_end")`（父会话边界）上，
 * 我们没有等价的"边界事件"可用；这里用**短定时器**（默认 600ms）近似：
 * 窗口内到达的都合并，窗口结束后一次发出。副作用是每条通知最多晚 600ms——远小于一次唤醒的成本。
 *
 * 边界：只合并**同一投递类别**（`wake` 与 `nextTurn` 分开），因为前者要唤醒、后者不该唤醒。
 * 窗口内只有一条时按原样发，不套合并标题（保持旧文案，避免"1 个作业完成"这种怪话）。
 */
import { recordWake, type WakeMode } from "./wake-receipt.js";

/** 默认持窗：600ms 足够收住"同一批作业先后收尾"，又不至于让人等出感觉。 */
export const NOTIFY_HOLD_MS = 600;

export interface NoticeMessage {
	customType: string;
	content: Array<{ type: "text"; text: string }>;
	display?: boolean;
	details?: unknown;
}

export interface NoticeItem {
	/** 完整消息体（单条时原样发送）。 */
	message: NoticeMessage;
	/** 需要写 wake.json 的 run 目录。 */
	runDirs: readonly string[];
	jobId: string;
	/** `wake` = 要唤醒主 agent；`nextTurn` = 只留档，等下次用户说话才进上下文。 */
	deliver: "wake" | "nextTurn";
}

export interface NotifyOutboxDeps {
	/** 发出消息。第二个参数是上游 `sendMessage` 的投递语义。 */
	send: (message: NoticeMessage, options: { triggerTurn?: boolean; deliverAs?: "followUp" | "nextTurn" }) => void;
	/** 当前主 agent 是否空闲（决定 `triggerTurn` 还是 `followUp`）。 */
	isIdle: () => boolean;
	holdMs?: number;
}

export interface NotifyOutbox {
	enqueue(item: NoticeItem): void;
	/** 立刻发完（退出前调用；测试也用它避免等定时器）。 */
	flush(): void;
	/** 观测用：还没发出去的条数。 */
	size(): number;
}

export function createNotifyOutbox(deps: NotifyOutboxDeps): NotifyOutbox {
	const holdMs = deps.holdMs ?? NOTIFY_HOLD_MS;
	let pending: NoticeItem[] = [];
	let timer: ReturnType<typeof setTimeout> | undefined;

	const flush = () => {
		if (timer) {
			clearTimeout(timer);
			timer = undefined;
		}
		const batch = pending;
		pending = [];
		for (const deliver of ["wake", "nextTurn"] as const) {
			const group = batch.filter((item) => item.deliver === deliver);
			if (!group.length) continue;
			deliverGroup(group, deliver);
		}
	};

	const deliverGroup = (group: NoticeItem[], deliver: NoticeItem["deliver"]) => {
		const message: NoticeMessage =
			group.length === 1
				? group[0].message
				: {
						customType: "codex-job",
						display: true,
						content: [
							{
								type: "text",
								text: [
									`Pi 后台：${group.length} 个作业结束`,
									"",
									group.map((item) => item.message.content[0]?.text ?? "").join("\n\n---\n\n"),
								].join("\n"),
							},
						],
						details: { merged: group.map((item) => item.message.details) },
					};
		const idle = deliver === "wake" ? deps.isIdle() : true;
		const mode: WakeMode = deliver === "nextTurn" ? "nextTurn" : idle ? "triggerTurn" : "followUp";
		// 决策只算一次：mode 与真正发出的 options 必须同源，否则 wake.json 会写"nextTurn"而实际当 followUp 重发。
		const options: { triggerTurn?: boolean; deliverAs?: "followUp" | "nextTurn" } =
			mode === "nextTurn" ? { deliverAs: "nextTurn" } : mode === "triggerTurn" ? { triggerTurn: true } : { deliverAs: "followUp" };
		let delivered = true;
		let error: unknown;
		try {
			deps.send(message, options);
		} catch (caught) {
			delivered = false;
			error = caught;
			// 只有 triggerTurn 允许降级成 followUp（它俩都是"要唤醒"）；
			// nextTurn 是**明确要求不唤醒**的静默留档，重发等于多烧一轮，且会与回执不符。
			if (mode === "triggerTurn") {
				try {
					deps.send(message, { deliverAs: "followUp" });
					delivered = true;
					error = undefined;
				} catch {
					/* 记在 wake.json 的 delivered=false 上 */
				}
			}
		}
		for (const item of group)
			recordWake(item.runDirs, {
				at: Date.now(),
				jobId: item.jobId,
				mode: delivered ? mode : mode === "nextTurn" ? "nextTurn" : "followUp",
				idle,
				delivered,
				...(error === undefined ? {} : { error: String((error as Error)?.message ?? error).slice(0, 300) }),
			});
	};

	return {
		enqueue(item) {
			pending.push(item);
			// 定时器不 unref：Node 22 上 unref 过的定时器在 promise 边界可能不落地（仓库实测过一次）。
			if (!timer) timer = setTimeout(flush, holdMs);
		},
		flush,
		size: () => pending.length,
	};
}
