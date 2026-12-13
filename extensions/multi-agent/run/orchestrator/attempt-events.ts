/**
 * 把 SDK / app-server 的 `AgentEvent` 流归约成 `RunResult` 字段的**纯逻辑**。
 *
 * 为什么存在：这段归约原先内联在 `sdk-attempt.ts::runSdkAttempt` 的事件循环里，与心跳写盘、
 * 事件日志、看板推送、取消顺序耦合在一起，评审（docs/review-ledger.json，sdk-attempt.ts）判为
 * "事件归约与写盘/取消顺序耦合"。抽出后归约可以被单测直接喂原始事件序列验证，
 * 而副作用的执行顺序仍由调用方（sdk-attempt）按返回的指令序列兑现。
 *
 * 边界与契约：本模块不碰 fs、不碰 signal、不碰看板——副作用一律以 `AttemptEventEffect`
 * 指令返回，调用方必须按数组顺序执行（顺序即语义：confirm-prompt 恒先于同事件的其余指令，
 * 与抽出前"先确认 prompt 再进 switch"逐条对齐）。唯一允许的外部依赖是 `eventToolCommand`
 * （同为纯函数）。状态（delta / toolCount / finished）由 `AttemptReduction` 跨事件累积，
 * 调用方在 `finished` 置位后必须立即退出事件循环。
 */
import { eventToolCommand } from "../../bridge/state-machine.js";
import type { AgentEvent, TransportName } from "../../bridge/transport.js";
import type { RunResult } from "../../core/types.js";

const turnStatuses = { done: "completed", failed: "failed", blocked: "skipped" } as const;

/** 跨事件累积的归约状态：delta 拼接分片消息，toolCount 供看板计数，finished 通知调用方退出循环。 */
export type AttemptReduction = {
	delta: string;
	toolCount: number;
	finished: boolean;
};

export function createAttemptReduction(): AttemptReduction {
	return { delta: "", toolCount: 0, finished: false };
}

/**
 * 归约器无法自己执行的副作用，以指令交回调用方。
 * `abort-report-tool` 单独成指令而不是直接 throw：取消动作（interrupt 子进程）只有
 * 调用方持有句柄，且抛出必须发生在取消之后——顺序由调用方的执行保证。
 */
export type AttemptEventEffect =
	| { kind: "confirm-prompt" }
	| { kind: "record-identity"; threadId: string }
	| { kind: "push-progress"; text: string; force: boolean }
	| { kind: "abort-report-tool" };

export type AttemptEventContext = {
	transport: TransportName;
	/** "SDK" 或 "app-server"：仅用于拼 turn 失败的错误文案，与抽出前一致。 */
	transportLabel: string;
	/** 报告修复派发是纯文本任务：出现任何工具调用即判违规（调用方负责取消并抛出）。 */
	reportOnly?: boolean;
};

/**
 * 归约单个事件：就地更新 `result` 与 `reduction`，返回需要调用方兑现的副作用指令。
 * 分支语义与抽出前 `runSdkAttempt` 事件循环逐条对应，改这里前先读 sdk-attempt.test.ts。
 */
export function reduceAttemptEvent(
	result: RunResult,
	reduction: AttemptReduction,
	event: AgentEvent,
	context: AttemptEventContext,
): AttemptEventEffect[] {
	const effects: AttemptEventEffect[] = [];
	// prompt 已被消费的证据：这些事件任一到达即回调 onPromptAccepted。
	// 每条消息至多一次由调用方置空保证；turn.finished 只有 done 才确认——failed/blocked
	// 不回调，与抽出前的条件逐字一致（抽出第一版在这里漏了 done 限定，行为漂移）。
	if (
		event.kind === "turn.started" ||
		event.kind === "message.delta" ||
		event.kind === "message.completed" ||
		event.kind === "tool.result" ||
		(event.kind === "turn.finished" && event.status === "done")
	)
		effects.push({ kind: "confirm-prompt" });

	switch (event.kind) {
		case "session.started":
			result.threadId = event.id;
			effects.push({ kind: "record-identity", threadId: event.id });
			break;
		case "message.delta":
			reduction.delta += event.text;
			effects.push({ kind: "push-progress", text: `生成中 ${reduction.delta.length} 字`, force: false });
			break;
		case "message.completed":
			reduction.delta = "";
			result.messages.push(event.text);
			result.lastMessage = event.text;
			break;
		case "tool.result":
			if (context.reportOnly) {
				effects.push({ kind: "abort-report-tool" });
				break;
			}
			reduction.toolCount += 1;
			result.commands.push(eventToolCommand(event, context.transport));
			effects.push({ kind: "push-progress", text: `[tool] ${event.summary ?? "返回"}`, force: true });
			break;
		case "usage":
			// usage 事件是可选字段快照：缺省字段保留旧值，不能用 undefined 覆盖已累计的数。
			result.usage = {
				input: event.input ?? result.usage.input,
				cached: event.cached ?? result.usage.cached,
				output: event.output ?? result.usage.output,
				reasoning: event.reasoning ?? result.usage.reasoning,
			};
			result.credits = event.costCredits ?? result.credits;
			break;
		case "turn.finished":
			// 流被掐断时可能只剩 delta 没有 message.completed：终局把残片当作最后一条消息保留。
			if (reduction.delta) {
				result.messages.push(reduction.delta);
				result.lastMessage = reduction.delta;
			}
			result.status = turnStatuses[event.status];
			if (event.status === "done") result.exitCode = 0;
			result.error = event.status === "done" ? undefined : (event.reason ?? `${context.transportLabel} turn ${event.status}`);
			reduction.finished = true;
			break;
	}
	return effects;
}
