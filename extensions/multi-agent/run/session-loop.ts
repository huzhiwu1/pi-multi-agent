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
import { readThreadLeaseWaitMs, UUID_RE } from "../core/config.js";
import type { PrepOk, RunResult } from "../core/types.js";
import { skipResult } from "./report.js";
import { prepareAttemptId } from "../core/run-identity.js";
import { acquireThreadLease, releaseThreadLease, type ThreadLease } from "./thread-lease.js";
import { compileTurnPrompt, createSteeringQueue, needsAnotherTurn, type SteeringQueue } from "./session.js";
import { appendRetryDetail } from "../store/logs.js";
import { namedSessions, resolveNamedSession, type JournalSession } from "../store/session-index.js";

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
	/**
	 * 租约键取 runId（不是 threadId）：acquire 对**同一 attempt 幂等**，所以续跑/多轮里
	 * 反复进入这个会话不会自己把自己挡住。
	 *
	 * 以前这里只在 `maxTurns>1` 时才取租约——单次 resume / 续跑 / 答案恢复于是完全没有保护：
	 * qoder 同进程并发会硬撞 `SESSION_ALREADY_OPEN`，codex 跨进程则会被我们自己的兜底抢走 writer
	 * （I-078 P1/P2/P4）。现在**每条拿到 threadId 的路径都取**。
	 */
	const leaseAttemptId = prepareAttemptId(run.runId);
	let heldThreadLease: ThreadLease | undefined;
	/**
	 * 拿租约；拿不到时按 `waitMs` 有界排队（默认 30s，见 readThreadLeaseWaitMs）。
	 * 为什么排队而不是立刻失败：持有者常常是"刚刚超时、正在收尾"的那一轮，等 1~3s 就能续上；
	 * 立刻换新会话要整轮重读 brief，代价大得多。
	 */
	const claimRunThread = async (threadId: string, waitMs = 0): Promise<boolean> => {
		if (heldThreadLease?.threadId === threadId) return true;
		// 换会话（续跑/steer 改了 threadId）时必须先放掉旧租约：直接覆盖句柄会让旧租约一直挂着，
		// 直到进程退出或 TTL 过期——期间别的 run resume 那个会话会排队等一个没人持有的锁
		// （评审 set3 medium，实测可复现）。
		if (heldThreadLease) {
			releaseThreadLease(heldThreadLease.threadId, heldThreadLease.attemptId);
			heldThreadLease = undefined;
		}
		const deadline = Date.now() + Math.max(0, waitMs);
		for (;;) {
			heldThreadLease = acquireThreadLease({ threadId, attemptId: leaseAttemptId, runDir: run.runDir });
			if (heldThreadLease) return true;
			if (Date.now() >= deadline) return false;
			// 持有者信息写进 progress.log：事后能回答"这次为什么等了/为什么换了会话"
			appendRetryDetail(run.runDir, 0, `thread ${threadId.slice(0, 36)} 被另一个活跃 run 持有，排队等待`);
			// **不要 unref**：这是"排队等租约"的等待，unref 的定时器意味着进程可以在这段等待里退出
			// （Node 22 的测试运行器会直接报 "Promise resolution is still pending but the event loop
			// has already resolved"；本轮 CI 就是因此两条租约用例红、本地 Node 24 绿）。
			await new Promise<void>((resolve) => setTimeout(resolve, Math.min(500, Math.max(50, deadline - Date.now()))));
		}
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
			if (resume && !(await claimRunThread(resume, turns === 1 ? readThreadLeaseWaitMs() : 0))) {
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
			// 这一轮跑完后才拿到 threadId（全新会话）：租约只是"后续 turn 与别的进程"的保护，
			// 拿不到**不能**把已经干完的活判废——那会变成"活干完了却记 failed"。
			// 真正的拦截在 loop 顶部：resume 之前先拿租约，拿不到才排队/失败。
			if (candidate.threadId && !(await claimRunThread(candidate.threadId)))
				appendRetryDetail(run.runDir, 0, `thread ${candidate.threadId.slice(0, 36)} 已被另一活跃 run 持有，本轮不再续用该会话`);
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
		// 先关会话再放租约：反过来会让下一个 run 拿到租约却撞上仍在打开的会话槽
		// （SDK 只对 state==="closing" 排队，"cancel 还没跑到 close"它管不到）。
		liveSession?.close();
		if (heldThreadLease) releaseThreadLease(heldThreadLease.threadId, heldThreadLease.attemptId);
	}
}

/**
 * 单轮快捷路径（没有 steering、没有 liveSession 时）也要**持租约**。
 *
 * 以前这条路径直接 `attempt()`，完全绕过 `runSessionTurns` 里的 `claimRunThread`——
 * 于是两个进程可以对同一个 thread 各开一个会话（qoder 撞 `SESSION_ALREADY_OPEN`、
 * codex 被自家兜底抢走 writer）。I-078 之后租约覆盖了续跑/多轮，唯独漏了这条快捷路径
 * （评审 set3 high）。
 */
function runSingleTurnLeased(options: Omit<Parameters<typeof runSessionTurns>[0], "queue">) {
	const threadId = options.run.resumeThread;
	if (!threadId) return options.attempt({ turn: 1, resume: undefined, forkFrom: options.run.forkFrom });
	const attemptId = prepareAttemptId(options.run.runId);
	const deadline = Date.now() + readThreadLeaseWaitMs();
	const tryClaim = () => acquireThreadLease({ threadId, attemptId, runDir: options.run.runDir });
	let lease = tryClaim();
	if (!lease) {
		appendRetryDetail(options.run.runDir, 0, `thread ${threadId.slice(0, 36)} 被另一个活跃 run 持有（单轮路径），排队等待`);
		return (async () => {
			while (!lease && Date.now() < deadline) {
				// 不 unref：等待期间进程必须活着（Node 22 上 unref 会让 promise 不落地）。
				await new Promise<void>((resolve) => setTimeout(resolve, 100));
				lease = tryClaim();
			}
			if (!lease)
				return {
					...skipResult(options.run.name, "thread 被另一个活跃 run 持有"),
					id: options.run.runId,
					runDir: options.run.runDir,
					error: `thread ${threadId} 被另一个活跃 run 持有（等满 ${Math.round(readThreadLeaseWaitMs() / 1000)}s 仍未释放）`,
				} as RunResult;
			try {
				return await options.attempt({ turn: 1, resume: threadId, forkFrom: options.run.forkFrom });
			} finally {
				releaseThreadLease(lease.threadId, lease.attemptId);
			}
		})();
	}
	return (async () => {
		try {
			return await options.attempt({ turn: 1, resume: threadId, forkFrom: options.run.forkFrom });
		} finally {
			releaseThreadLease(lease.threadId, lease.attemptId);
		}
	})();
}

/** Standalone callers without a registry only need a queue for explicit steering. */
export function runTaskSession(steer: string[] | undefined, options: Omit<Parameters<typeof runSessionTurns>[0], "queue">) {
	const multiTurnEnabled = (options.maxTurns ?? 1) > 1;
	if (!steer?.length && !options.steeringHistory && !multiTurnEnabled && (!options.liveSessions || options.signal?.aborted))
		return runSingleTurnLeased(options);
	const queue = createSteeringQueue();
	for (const message of steer ?? []) queue.push(message);
	return runSessionTurns({ ...options, queue, preserveUnsteeredResult: !steer?.length && !multiTurnEnabled });
}

/**
 * 名字 → 会话指针：只从编排日志的 settled 事实解析（B4：会话只存指针）。
 *
 * 以前的 `codex-threads.json` 是我们自己维护的第二份会话索引，两个 Pi 同时写会互相覆盖；
 * 现在名字只是日志里的一个字段，指针（threadId/cwd）取最近一次带会话的 run。
 */
export function resolveSessionThread(ref: string): { threadId?: string; session?: JournalSession; error?: string } {
	if (UUID_RE.test(ref)) return { threadId: ref };
	const session = resolveNamedSession(ref);
	if (!session?.threadId) {
		const known = namedSessions().map((item) => item.name);
		return {
			error: `未找到会话「${ref}」。可用名字：${known.length ? known.join("、") : "（无；可从 /codex runs 里挑 runId，或用完整 threadId）"}`,
		};
	}
	return { threadId: session.threadId, session };
}

/** An answer already carries its resolved continuation and must bypass the registry lookup. */
export function resolveSessionResume(ref: string | undefined, cwd: string, answer: boolean) {
	if (!ref) return { note: "" };
	if (answer) return { resumeThread: ref, note: "" };
	const { threadId, session, error } = resolveSessionThread(ref);
	if (!threadId) return { error: error ?? "会话解析失败" };
	// Threads bind to their original cwd, so a cross-workspace resume needs a fork.
	if (session?.cwd && resolve(session.cwd) !== cwd)
		return { forkFrom: session.threadId, note: `（会话 ${ref} 绑定在 ${session.cwd} → 已 fork 到 ${cwd}）` };
	return { resumeThread: threadId, note: "" };
}
