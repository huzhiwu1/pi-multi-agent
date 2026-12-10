import type { StreamState, StreamUpdate } from "./qoder-events.js";
import { addStreamUsage, readStreamEvent, streamUpdate } from "./qoder-events.js";

function codexItem(event: any, update: StreamUpdate, reportOnly: boolean): void {
	const item = event.item ?? {};
	if (
		(item.type === "command_execution" && event.type === "item.started") ||
		(reportOnly && !["agent_message", "reasoning"].includes(item.type))
	)
		update.effects.push({ type: "tool" });
	if (item.type === "agent_message" && typeof item.text === "string" && item.text.trim()) {
		update.effects.push({ type: "message", text: item.text, final: true }, { type: "progress", text: item.text });
	} else if (item.type === "command_execution") {
		if (event.type === "item.completed") {
			update.effects.push(
				{ type: "command", command: { command: String(item.command ?? ""), exitCode: item.exit_code ?? null } },
				{ type: "progress", text: `$ ${String(item.command ?? "").slice(0, 80)}` },
			);
		}
	} else if (item.type === "error" && typeof item.message === "string") {
		update.errorKind = /is ignored|unrecognized configuration/i.test(item.message) ? "ignored" : "item";
		if (update.errorKind !== "ignored") {
			update.effects.push(
				{ type: "message", text: `[codex error] ${item.message}`, final: false },
				{ type: "progress", text: `[error] ${item.message.slice(0, 80)}` },
			);
		}
	}
}

/** Pure Codex JSONL decoder; the supplied usage/thread snapshot is never mutated. */
export function parseCodexStream(input: unknown, state: StreamState, reportOnly = false): StreamUpdate {
	const event = readStreamEvent(input);
	const update = streamUpdate(event, state);
	switch (event?.type) {
		case "thread.started":
			// Preserve HEAD's replacement behavior for repeated Codex thread.started events.
			update.threadId = event.thread_id;
			break;
		case "turn.completed":
			update.turnDone = true;
			addStreamUsage(update, event.usage ?? {}, "cached_input_tokens");
			update.usage.reasoning += event.usage?.reasoning_output_tokens ?? 0;
			break;
		case "item.started":
		case "item.completed":
			codexItem(event, update, reportOnly);
			break;
		case "turn.failed": {
			const message = String(event.error?.message ?? "turn failed");
			update.errorKind = "turn";
			// 必须作为上游错误交出去：额度/限流分类靠它，而 stderrTail 只有尾部 2KB
			// （实测额度文案被截断成 "it. Upgrade to Pro…"，正则再也看不到 "usage limit"）。
			update.upstreamError = event;
			update.effects.push(
				{ type: "error", text: message.slice(0, 600) },
				{ type: "log", text: `[turn.failed] ${message.slice(0, 180)}` },
			);
			break;
		}
	}
	return update;
}
