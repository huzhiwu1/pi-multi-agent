/**
 * Owns the turn boundary for text steering. The queue supplies delivery receipts,
 * while orchestration supplies attempts with their existing transport and recovery.
 * Waiting for settlement keeps steering out of a running process and preserves
 * the sandbox and model chosen at dispatch.
 */
import { cancellationReason } from "../bridge/termination.js";
import { UUID_RE } from "../core/config.js";
import { loadThreads } from "../store/runs.js";
import type { PrepOk, RunResult, ThreadRecord } from "../core/types.js";
import { skipResult } from "./report.js";
import { compileTurnPrompt, createSteeringQueue, needsAnotherTurn, type SteeringQueue } from "./session.js";

export const MAX_STEERING_MESSAGES = 8;
const MAX_SESSION_TURNS = 4;

type SessionAttempt = (input: { turn: number; prompt?: string; resume?: string; forkFrom?: string }) => Promise<RunResult>;

export async function runSessionTurns(options: {
	queue: SteeringQueue;
	run: Pick<PrepOk, "name" | "runId" | "runDir" | "resumeThread" | "forkFrom">;
	attempt: SessionAttempt;
	signal?: AbortSignal;
}): Promise<RunResult> {
	const { queue, run, attempt, signal } = options;
	let result = { ...skipResult(run.name, "cancelled before first turn"), id: run.runId, runDir: run.runDir };
	let turns = 0;
	let dropReason = "session reached the turn limit";
	while (!signal?.aborted) {
		const batch = turns ? queue.drainUndelivered() : [];
		// The initial brief must settle before any queued delta can enter the prompt.
		const prompt = turns ? compileTurnPrompt({ task: "", turn: turns + 1, deltas: batch }) : undefined;
		const resume = turns ? result.threadId : run.resumeThread;
		const candidate = await attempt({ turn: ++turns, prompt, resume, forkFrom: turns === 1 ? run.forkFrom : undefined });
		result = { ...candidate, id: run.runId, runDir: run.runDir, threadId: candidate.threadId ?? resume };
		// Admission can skip a turn entirely, and cancellation can win before delivery.
		if (candidate.status !== "skipped" && candidate.status !== "aborted") queue.markDelivered(batch, turns);
		if (candidate.status === "aborted" || signal?.aborted) break;
		if (candidate.status !== "completed" || !result.threadId) {
			dropReason =
				candidate.status === "completed" ? "no thread available for continuation" : `session ended with status ${candidate.status}`;
			break;
		}
		if (!needsAnotherTurn({ pending: queue.pending(), maxTurns: MAX_SESSION_TURNS, turn: turns })) break;
	}
	if (signal?.aborted || result.status === "aborted") {
		dropReason = "session cancelled before delivery";
	}
	if ((signal?.aborted && result.status !== "failed") || result.status === "aborted") {
		result.status = "aborted";
		result.cancelReason ??= cancellationReason(result.status, signal);
	}
	queue.markDelivered(queue.drainUndelivered(), turns, true, dropReason);
	return { ...result, turns, steering: queue.receiptEntries() };
}

/** Bypass the queue entirely so legacy results keep their serialized shape. */
export function runTaskSession(steer: string[] | undefined, options: Omit<Parameters<typeof runSessionTurns>[0], "queue">) {
	if (!steer?.length) return options.attempt({ turn: 1, resume: options.run.resumeThread, forkFrom: options.run.forkFrom });
	const queue = createSteeringQueue();
	for (const message of steer) queue.push(message);
	return runSessionTurns({ ...options, queue });
}

/** Keep named and explicit thread references on the same continuation path. */
export function resolveSessionThread(ref: string): { threadId?: string; record?: ThreadRecord; error?: string } {
	const registry = loadThreads();
	if (UUID_RE.test(ref)) return { threadId: ref };
	const rec = registry[ref];
	if (!rec?.threadId) {
		const known = Object.keys(registry).slice(0, 8);
		return { error: `未找到会话「${ref}」。已登记：${known.length ? known.join("、") : "（无）"}` };
	}
	return { threadId: rec.threadId, record: rec };
}
