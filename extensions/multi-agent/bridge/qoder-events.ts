import type { RunResult } from "../core/types.js";

/** Ordered effects keep progress callbacks at the same point as their result mutations. */
export type StreamEffect =
	| { type: "message"; text: string; final: boolean }
	| { type: "lastMessage" | "error" | "progress" | "log"; text: string }
	| { type: "command"; command: RunResult["commands"][number] }
	| { type: "tool" }
	| { type: "credits"; value: number };
export type StreamState = Pick<RunResult, "threadId" | "usage">;
export interface StreamUpdate extends StreamState {
	effects: StreamEffect[];
	turnDone: boolean;
	upstreamError?: unknown;
	errorKind?: "upstream" | "ignored" | "item" | "turn" | "result" | "tool";
}

export function readStreamEvent(input: unknown): any {
	try {
		const event = typeof input === "string" ? JSON.parse(input) : input;
		return event && typeof event === "object" ? event : undefined;
	} catch {
		return undefined;
	}
}

export function streamUpdate(event: any, state: StreamState): StreamUpdate {
	const upstream =
		event?.type === "turn.failed" ||
		event?.type === "error" ||
		event?.item?.type === "error" ||
		(event?.type === "result" && event?.is_error);
	return {
		threadId: state.threadId,
		usage: { ...state.usage },
		effects: [],
		turnDone: false,
		...(upstream ? { upstreamError: event, errorKind: "upstream" as const } : {}),
	};
}

/** 只有有限数值才参与累加：CLI 偶尔把 token 数回成字符串，`+=` 会变成字符串拼接，
 * 然后这个"用量"一路进回执和成本结算，错得毫无痕迹。 */
const tokens = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

export function addStreamUsage(update: StreamUpdate, usage: any, cachedKey: string): void {
	update.usage.input += tokens(usage?.input_tokens);
	update.usage.cached += tokens(usage?.[cachedKey]);
	update.usage.output += tokens(usage?.output_tokens);
}
