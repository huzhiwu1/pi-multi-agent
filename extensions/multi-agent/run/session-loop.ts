/**
 * Owns the turn boundary for deferred steering. The queue supplies delivery receipts,
 * while orchestration supplies attempts with their existing transport and recovery.
 * Waiting for settlement keeps queued text out of one-shot transports and preserves
 * the sandbox and model chosen at dispatch.
 */
import { resolve } from "node:path";
import type { LiveSession, LiveSessions } from "../bridge/live-sessions.js";
import type { SteeringReceiptEntry } from "../core/steering.js";
import { cancellationReason } from "../bridge/termination.js";
import { UUID_RE } from "../core/config.js";
import { loadThreads } from "../store/runs.js";
import type { PrepOk, RunResult, ThreadRecord } from "../core/types.js";
import { skipResult } from "./report.js";
import { prepareAttemptId } from "../core/run-identity.js";
import { acquireThreadLease, releaseThreadLease, type ThreadLease } from "./thread-lease.js";
import { compileTurnPrompt, createSteeringQueue, needsAnotherTurn, type SteeringQueue } from "./session.js";

export const MAX_STEERING_MESSAGES = 8;
const MAX_SESSION_TURNS = 4;

type SessionAttempt = (input: {
	turn: number;
	prompt?: string;
	resume?: string;
	forkFrom?: string;
	liveSession?: LiveSession;
	confirmDelivery?: () => void;
}) => Promise<RunResult>;

export async function runSessionTurns(options: {
	queue: SteeringQueue;
	run: Pick<PrepOk, "name" | "runId" | "runDir" | "taskId" | "resumeThread" | "forkFrom">;
	attempt: SessionAttempt;
	signal?: AbortSignal;
	liveSessions?: LiveSessions;
	preserveUnsteeredResult?: boolean;
	steeringHistory?: { turns: number; steering: SteeringReceiptEntry[] };
	/** 已交报告是唯一正常终态；未传时只保留 steering 多轮。 */
	submittedReport?: () => boolean;
	/** 自动续轮预算；steering 仍有独立的四轮上限，默认 1 不改变旧调用。 */
	maxTurns?: number;
}): Promise<RunResult> {
	const { queue, run, attempt, signal, liveSessions, steeringHistory } = options;
	let result = { ...skipResult(run.name, "cancelled before first turn"), id: run.runId, runDir: run.runDir };
	let unsteeredResult = result;
	let turns = 0;
	let dropReason = "session reached the turn limit";
	const leaseAttemptId = options.maxTurns !== undefined && options.maxTurns > 1 ? prepareAttemptId(run.runId) : undefined;
	let heldThreadLease: ThreadLease | undefined;
	const claimRunThread = (threadId: string): boolean => {
		if (!leaseAttemptId || heldThreadLease?.threadId === threadId) return true;
		heldThreadLease = acquireThreadLease({ threadId, attemptId: leaseAttemptId, runDir: run.runDir });
		return heldThreadLease !== undefined;
	};
	const liveEntries: SteeringReceiptEntry[] = [];
	const liveSession = liveSessions?.open(
		run.runId,
		queue,
		(reason) => {
			liveEntries.push(
				reason === undefined
					? { turn: turns, status: "applied" }
					: { turn: turns, status: "dropped", reason: signal?.aborted ? "session cancelled before delivery" : reason },
			);
		},
		{ runDir: run.runDir, taskId: run.taskId },
	);
	try {
		while (!signal?.aborted) {
			const batch = turns ? queue.drainUndelivered() : [];
			// The initial brief must settle before any queued delta can enter the prompt.
			const prompt = turns ? compileTurnPrompt({ task: "", turn: turns + 1, deltas: batch }) : undefined;
			const resume = turns ? result.threadId : run.resumeThread;
			turns++;
			const confirmDelivery = batch.length
				? () => {
						queue.markDelivered(batch, turns);
						liveSession?.confirmDelivery(batch);
						liveSessions?.notify();
					}
				: undefined;
			let candidate: RunResult;
			if (resume && !claimRunThread(resume)) {
				candidate = { ...skipResult(run.name, `thread ${resume} 仍被另一个活跃 run 持有`), status: "failed" };
			} else {
				try {
					candidate = await attempt({
						turn: turns,
						prompt,
						resume,
						forkFrom: turns === 1 ? run.forkFrom : undefined,
						liveSession,
						confirmDelivery,
					});
				} catch (error) {
					// Keep the original exception contract when there is no steering history to settle.
					if (!queue.all().length && !liveEntries.length && !steeringHistory) throw error;
					const failure = error instanceof Error ? error.message : String(error);
					candidate = { ...skipResult(run.name, failure), status: signal?.aborted ? "aborted" : "failed" };
				}
			}
			if (candidate.threadId && !claimRunThread(candidate.threadId)) {
				candidate = { ...candidate, status: "failed", error: `thread ${candidate.threadId} 仍被另一个活跃 run 持有` };
			}
			await liveSession?.settle();
			unsteeredResult = candidate;
			// continuation 发生在一个 turn 内，turns 发生在会话层；跨 turn 时必须累加而不是被新结果覆盖。
			const continuations = (result.continuations ?? 0) + (candidate.continuations ?? 0);
			result = {
				...candidate,
				id: run.runId,
				runDir: run.runDir,
				threadId: candidate.threadId ?? resume,
				...(continuations > 0 ? { continuations } : {}),
			};
			// A successful result also confirms delivery for callers without a transport callback.
			if (candidate.status === "completed" || candidate.status === "awaiting") confirmDelivery?.();
			if (candidate.status === "aborted" || signal?.aborted) break;
			if (candidate.status !== "completed" || !result.threadId) {
				dropReason =
					candidate.status === "completed"
						? "no thread available for continuation"
						: `session ended with status ${candidate.status}`;
				break;
			}
			const steeringTurn = needsAnotherTurn({ pending: queue.pending(), maxTurns: MAX_SESSION_TURNS, turn: turns });
			const automaticTurn =
				options.maxTurns !== undefined &&
				needsAnotherTurn({
					pending: 0,
					maxTurns: options.maxTurns,
					turn: turns,
					submittedReport: options.submittedReport,
				});
			if (!steeringTurn && !automaticTurn) {
				// 报告缺失且自动预算耗尽是显式收尾原因；steering 自己的四轮上限仍走旧回执。
				if (
					options.maxTurns !== undefined &&
					options.maxTurns > 1 &&
					turns >= options.maxTurns &&
					options.submittedReport?.() === false
				)
					result.endReason = "turn-limit";
				break;
			}
		}
		if (signal?.aborted || result.status === "aborted") {
			dropReason = "session cancelled before delivery";
		}
		if ((signal?.aborted && result.status !== "failed") || result.status === "aborted") {
			result.status = "aborted";
			result.cancelReason ??= cancellationReason(result.status, signal);
		}
		const undelivered = queue.drainUndelivered();
		queue.markDelivered(undelivered, turns, true, dropReason);
		liveSession?.confirmDelivery(undelivered);
		const currentSteering = [...queue.receiptEntries(), ...liveEntries].sort((left, right) => left.turn - right.turn);
		// Answers resume the same run ID, so their delivery ordinals follow any previously settled turns.
		const offset = steeringHistory?.turns ?? 0;
		const steering = [
			...(steeringHistory?.steering ?? []),
			...currentSteering.map((entry) => ({ ...entry, turn: entry.turn + offset })),
		];
		// Ordinary runs keep their existing result shape unless steering actually took place.
		return !steering.length && options.preserveUnsteeredResult ? unsteeredResult : { ...result, turns: turns + offset, steering };
	} finally {
		if (heldThreadLease) releaseThreadLease(heldThreadLease.threadId, heldThreadLease.attemptId);
		liveSession?.close();
	}
}

/** Standalone callers without a registry only need a queue for explicit steering. */
export function runTaskSession(steer: string[] | undefined, options: Omit<Parameters<typeof runSessionTurns>[0], "queue">) {
	const multiTurnEnabled = (options.maxTurns ?? 1) > 1;
	if (!steer?.length && !options.steeringHistory && !multiTurnEnabled && (!options.liveSessions || options.signal?.aborted))
		return options.attempt({ turn: 1, resume: options.run.resumeThread, forkFrom: options.run.forkFrom });
	const queue = createSteeringQueue();
	for (const message of steer ?? []) queue.push(message);
	return runSessionTurns({ ...options, queue, preserveUnsteeredResult: !steer?.length && !multiTurnEnabled });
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

/** An answer already carries its resolved continuation and must bypass the registry lookup. */
export function resolveSessionResume(ref: string | undefined, cwd: string, answer: boolean) {
	if (!ref) return { note: "" };
	if (answer) return { resumeThread: ref, note: "" };
	const { threadId, record, error } = resolveSessionThread(ref);
	if (!threadId) return { error: error ?? "会话解析失败" };
	// Threads bind to their original cwd, so a cross-workspace resume needs a fork.
	if (record && resolve(record.cwd) !== cwd)
		return { forkFrom: record.threadId, resumeRecord: record, note: `（会话 ${ref} 绑定在 ${record.cwd} → 已 fork 到 ${cwd}）` };
	return { resumeThread: threadId, resumeRecord: record, note: "" };
}
