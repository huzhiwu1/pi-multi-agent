/**
 * Normalize transport events into a receipt-shaped outcome so stream ordering rules
 * can be tested without a live SDK. Transport adapters own IO and cancellation,
 * since they alone can release the underlying resources, and orchestration owns
 * timeouts because a deadline must cover setup and cleanup as well as iteration.
 */
import type { RunResult } from "../core/types.js";
import type { ReceiptStatus } from "../store/receipt.js";
import type { AgentEvent, TransportName } from "./transport.js";

export interface AgentEventOutcome {
	status: ReceiptStatus;
	threadId?: string;
	usage: RunResult["usage"] & { costCredits?: number };
	commands: RunResult["commands"];
	repairNeeded?: boolean;
	anomalies: string[];
	unknownCount: number;
	firstUnknown?: Extract<AgentEvent, { kind: "unknown" }>;
	bridgeError?: string;
}

// Keep receipts consistent across both event consumers while preserving the SDK command prefix.
export function eventToolCommand(event: Extract<AgentEvent, { kind: "tool.result" }>, transport: TransportName) {
	return { command: `${transport === "app-server" ? transport : "sdk"}:${event.id}`, exitCode: event.ok ? 0 : 1 };
}

export async function consumeAgentEvents(events: AsyncIterable<AgentEvent>, transport: TransportName): Promise<AgentEventOutcome> {
	const outcome: AgentEventOutcome = {
		status: "stalled",
		usage: { input: 0, cached: 0, output: 0, reasoning: 0 },
		commands: [],
		anomalies: [],
		unknownCount: 0,
	};
	// One phase instead of two booleans: a finished turn without a start can never be
	// constructed, so the only observable status is the one written into outcome.status.
	let phase: "idle" | "turned" | "finished" = "idle";
	try {
		for await (const event of events) {
			switch (event.kind) {
				case "session.started":
					if (event.id) outcome.threadId = event.id;
					else outcome.anomalies.push("session.started missing id");
					break;
				case "turn.started":
					if (Number.isInteger(event.turn)) {
						// A late start after settlement must not reopen a finished turn.
						if (phase !== "finished") phase = "turned";
					} else outcome.anomalies.push("turn.started missing or invalid turn");
					break;
				case "tool.result":
					if (!event.id || typeof event.ok !== "boolean") outcome.anomalies.push("tool.result missing id or ok");
					else if (phase !== "finished") outcome.commands.push(eventToolCommand(event, transport));
					break;
				case "usage":
					// Usage updates are snapshots with optional fields. A replay after settlement
					// must not replace the numbers attached to the first terminal event.
					if (phase !== "finished") {
						for (const field of ["input", "cached", "output", "reasoning", "costCredits"] as const) {
							const amount = event[field];
							if (typeof amount === "number" && Number.isFinite(amount)) outcome.usage[field] = amount;
						}
					}
					break;
				case "turn.finished":
					if (phase === "finished") {
						outcome.anomalies.push("duplicate turn.finished");
					} else if (phase === "idle") {
						// An out-of-order finish cannot settle a turn that never started.
						outcome.anomalies.push("turn.finished before turn.started");
					} else if (event.status === "done" || event.status === "failed" || event.status === "blocked") {
						phase = "finished";
						outcome.status = event.status;
					} else {
						outcome.anomalies.push("turn.finished missing or invalid status");
					}
					break;
				case "unknown":
					outcome.unknownCount++;
					outcome.firstUnknown ??= event;
					break;
			}
		}
	} catch (error) {
		// A stream can fail even after emitting a terminal event, for example during teardown.
		outcome.status = "failed";
		outcome.bridgeError = `${transport}: ${error instanceof Error ? error.message : String(error)}`;
	}
	return outcome;
}
