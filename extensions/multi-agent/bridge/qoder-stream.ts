import type { StreamState, StreamUpdate } from "./qoder-events.js";
import { addStreamUsage, readStreamEvent, streamUpdate } from "./qoder-events.js";

function assistantEffects(event: any, update: StreamUpdate): void {
	const blocks = Array.isArray(event.message?.content) ? event.message.content : [];
	const tools: string[] = [];
	for (const block of blocks) {
		if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
			update.effects.push({ type: "message", text: block.text, final: true }, { type: "progress", text: block.text });
		} else if (block?.type === "tool_use") {
			tools.push(String(block.name ?? "?"));
			update.effects.push({ type: "command", command: { command: String(block.name ?? "tool"), exitCode: null } });
		}
	}
	if (tools.length) update.effects.push({ type: "progress", text: `$ ${tools.join(", ")}` });
}

function toolResultEffects(event: any, update: StreamUpdate): void {
	const blocks = Array.isArray(event.message?.content) ? event.message.content : [];
	for (const block of blocks) {
		if (block?.type !== "tool_result") continue;
		const content =
			typeof block.content === "string"
				? block.content
				: Array.isArray(block.content)
					? block.content.map((part: any) => part?.text ?? "").join(" ")
					: "";
		const text = String(content).replace(/\s+/g, " ").trim().slice(0, 140);
		if (block.is_error) update.errorKind = "tool";
		if (text) update.effects.push({ type: "progress", text: `${block.is_error ? "[tool 失败] " : "[tool 返回] "}${text}` });
	}
}

function resultEffects(event: any, update: StreamUpdate): void {
	if (typeof event.result === "string" && event.result.trim()) update.effects.push({ type: "lastMessage", text: event.result });
	if (typeof event.total_credits === "number") update.effects.push({ type: "credits", value: event.total_credits });
	addStreamUsage(update, event.usage ?? {}, "cache_read_input_tokens");
	if (event.is_error === true || event.subtype === "error") {
		update.errorKind = "result";
		update.effects.push({ type: "error", text: typeof event.result === "string" ? event.result.slice(-500) : "qoder 返回 error" });
	}
}

/** Pure stream-json decoder. system/model events only contribute their first session_id. */
export function parseQoderStream(input: unknown, state: StreamState): StreamUpdate {
	const event = readStreamEvent(input);
	const update = streamUpdate(event, state);
	if (typeof event?.session_id === "string" && !update.threadId) update.threadId = event.session_id;
	switch (event?.type) {
		case "assistant":
			assistantEffects(event, update);
			break;
		case "user":
			toolResultEffects(event, update);
			break;
		case "result":
			update.turnDone = true;
			resultEffects(event, update);
			break;
	}
	return update;
}
