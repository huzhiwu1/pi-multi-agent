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

export function addStreamUsage(update: StreamUpdate, usage: any, cachedKey: string): void {
	update.usage.input += usage.input_tokens ?? 0;
	update.usage.cached += usage[cachedKey] ?? 0;
	update.usage.output += usage.output_tokens ?? 0;
}
