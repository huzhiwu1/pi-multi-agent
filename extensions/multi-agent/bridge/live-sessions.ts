/**
 * Owns live steering and the durable message relay for one Pi session.
 * Transports lend their active turn here; MCP messages arrive through each run's
 * messages/ directory, so a separate agent process never needs an in-memory handle.
 * Delivery state stays in the existing .sent markers, not in another truth table.
 */
import { existsSync, watch, type FSWatcher } from "node:fs";
import { readIdentity } from "../core/run-identity.js";
import { join } from "node:path";
import {
	ensureMessageDir,
	isSent,
	markSent,
	nextMessageId,
	pushMessage,
	readMessages,
	type ChannelMessage,
} from "../core/message-channel.js";
import { createSteerRelay, type DeliveryMetadata, type MessageDelivery, type MessageDeliveryResult } from "./message-relay.js";

type Delivery = { turnId?: string; send(text: string, expectedTurnId?: string): Promise<void> };
type Feedback = { status: "applied" | "deferred"; runId: string } | { status: "dropped"; runId: string; reason: string };
type QueuedMessage = { outcome?: string };

export type ChannelSendResult =
	| { status: "applied" | "deferred" | "queued"; runId: string; method: MessageDeliveryResult["method"] }
	| { status: "deduped"; runId: string; method: "duplicate" }
	| { status: "dropped"; runId: string; reason: string };

export function createLiveSessions(options: { runsDir?: string } = {}) {
	const sessions = new Map<string, ReturnType<typeof open>>();
	const listeners = new Set<(pending: number) => void>();
	const pending = () => [...sessions.values()].reduce((count, session) => count + session.pending(), 0);
	const notify = () => {
		const count = pending();
		for (const listener of listeners) {
			try {
				listener(count);
			} catch {
				// Display failures cannot undo queue admission or interrupt a turn.
			}
		}
	};

	/** A lead-addressed discovery is whiteboard input; task-addressed ones only reach that task. */
	async function relayDiscoveries(sourceRunId: string, sourceRunDir: string): Promise<void> {
		const discoveries = readMessages(sourceRunDir).filter(
			(message) =>
				message.from === "agent" && message.type === "discovery" && (message.to === "lead" || message.to.startsWith("task-")),
		);
		for (const message of discoveries) {
			for (const [targetRunId, target] of sessions) {
				if (targetRunId === sourceRunId || !target.runDir) continue;
				// 年龄闸：消息必须晚于目标 run 的开始。跨任务串味的最后一道防线——
				// 即便重放范围出错，昨天的结论也不会被塞进今天任务的上下文。
				const startedAt = readIdentity(target.runDir)?.startedAt;
				if (startedAt !== undefined && message.ts < startedAt) continue;
				if (message.to.startsWith("task-") && target.taskId !== message.to.slice("task-".length)) continue;
				const routed = message.to === "lead" ? { ...message, to: "agent" } : message;
				// atomicClaim preserves the original id in each target queue; .sent then provides
				// cross-restart idempotency while the in-memory admitted set covers a live session.
				pushMessage(target.runDir, routed);
				await target.deliver(routed);
			}
		}
	}

	function open(
		runId: string,
		queue: { push(text: string): QueuedMessage; pending(): number },
		record: (reason?: string) => void,
		openOptions: { runDir?: string; taskId?: string } = {},
	) {
		let target: Delivery | undefined;
		let active = true;
		let watcher: FSWatcher | undefined;
		let relay: MessageDelivery | undefined;
		const runDir = openOptions.runDir && existsSync(openOptions.runDir) ? openOptions.runDir : undefined;
		const inFlight = new Set<Promise<Feedback>>();
		const relayWork = new Set<Promise<void>>();
		const queuedMessages = new Map<QueuedMessage, DeliveryMetadata>();
		const admitted = new Set<string>();
		const pendingQueue = () => queue.pending();

		const schedule = (sourceRunId: string, sourceRunDir: string) => {
			const work = relayDiscoveries(sourceRunId, sourceRunDir)
				.catch((error) => record(`message relay: ${error instanceof Error ? error.message : String(error)}`))
				.finally(() => relayWork.delete(work));
			relayWork.add(work);
		};
		const session = {
			runId,
			runDir,
			taskId: openOptions.taskId,
			pending: pendingQueue,
			attach(delivery: Delivery) {
				target = delivery;
				// A stale cleanup must not detach a replacement transport.
				return () => {
					if (target === delivery) target = undefined;
				};
			},
			async steer(text: string, expectedTurnId?: string, metadata?: DeliveryMetadata): Promise<Feedback> {
				if (!active) return dropped(runId);
				const delivery = target;
				if (expectedTurnId !== undefined && expectedTurnId !== delivery?.turnId)
					throw new Error(`Cannot steer: expected turn ${expectedTurnId}, active turn ${delivery?.turnId ?? "none"}`);
				if (!delivery) {
					const queued = queue.push(text);
					if (metadata) queuedMessages.set(queued, metadata);
					notify();
					return { status: "deferred", runId };
				}
				const deliveryResult = (async (): Promise<Feedback> => {
					try {
						await delivery.send(text, expectedTurnId ?? delivery.turnId);
					} catch (error) {
						record(error instanceof Error ? error.message : String(error));
						throw error;
					}
					record();
					return { status: "applied", runId };
				})();
				inFlight.add(deliveryResult);
				try {
					return await deliveryResult;
				} finally {
					inFlight.delete(deliveryResult);
				}
			},
			deliver(message: ChannelMessage): Promise<MessageDeliveryResult> {
				if (!runDir || !relay) return Promise.resolve({ delivered: false, method: "queue-only" });
				if (admitted.has(message.id) && !isSent(runDir, message.id))
					return Promise.resolve({ delivered: false, method: "queue-only" });
				admitted.add(message.id);
				return relay.deliver(message);
			},
			/** Deferred steering becomes sent only when the next prompt is actually accepted. */
			confirmDelivery(batch: readonly QueuedMessage[]) {
				for (const queued of batch) {
					const metadata = queuedMessages.get(queued);
					if (metadata && queued.outcome === "applied") markSent(metadata.runDir, metadata.messageId, "steer");
					queuedMessages.delete(queued);
				}
			},
			// Wait for transport acknowledgements and file-relay work before closing the turn.
			settle: () => Promise.allSettled([...inFlight, ...relayWork]),
			close() {
				active = false;
				target = undefined;
				watcher?.close();
				if (sessions.get(runId) === session) sessions.delete(runId);
				notify();
			},
		};
		sessions.delete(runId);
		sessions.set(runId, session);
		if (runDir) {
			relay = createSteerRelay((_run, text, metadata) => session.steer(text, undefined, metadata), runId, runDir);
			ensureMessageDir(runDir);
			watcher = watch(join(runDir, "messages"), () => schedule(runId, runDir));
			watcher.on("error", (error) => record(`message watcher: ${error.message}`));
			// 只重放**本会话已知的** run（sessions 里的那些）+ 刚打开的这个。
			// 曾经的写法是扫 runsDir 下**全部**历史目录再 schedule：于是很久以前某个 run 的
			// discovery 会被重新走一遍广播，被推进**新开**的 run 的 messages/ —— 新任务的 agent
			// 读到上一批任务的结论，回了一份完全无关的报告（2026-12-13 两个外派任务因此报废，
			// 白烧约 150 credits）。缺的这一环是"重放范围"，不是"重放本身"。
			const replayable = new Set<string>([runId]);
			for (const [activeRunId] of sessions) replayable.add(activeRunId);
			for (const id of replayable) {
				const dir = id === runId ? runDir : sessions.get(id)?.runDir;
				if (dir && existsSync(dir)) schedule(id, dir);
			}
		}
		notify();
		return session;
	}

	function dropped(runId: string): Extract<Feedback, { status: "dropped" }> {
		return { status: "dropped", runId, reason: "run 已终态或当前 Pi 会话没有可投递的 run" };
	}

	return {
		open,
		async steer(runRef: string, text: string, expectedTurnId?: string): Promise<Feedback> {
			const runId = runRef === "latest" ? ([...sessions.keys()].at(-1) ?? runRef) : runRef;
			return sessions.get(runId)?.steer(text, expectedTurnId) ?? dropped(runId);
		},
		/** Pi's message entry point: live runs steer immediately; settled runs retain a queue-only message. */
		async sendMessage(runRef: string, body: string, requestId?: string): Promise<ChannelSendResult> {
			const runId = runRef === "latest" ? ([...sessions.keys()].at(-1) ?? runRef) : runRef;
			const target = sessions.get(runId);
			const runDir = target?.runDir ?? (options.runsDir ? join(options.runsDir, runId) : undefined);
			if (!runDir || !existsSync(runDir)) return dropped(runId);
			const message: ChannelMessage = {
				id: nextMessageId(),
				from: "lead",
				to: "agent",
				type: "info",
				body,
				ts: Date.now(),
				requestId,
			};
			const pushed = pushMessage(runDir, message);
			if (pushed.deduped) {
				// 同一 requestId 已经入队/投递过：不再投第二次，否则下游 agent 会读到两遍同样的指示。
				return { status: "deduped", runId, method: "duplicate" };
			}
			if (!target) {
				return { status: "queued", runId, method: "queue-only" };
			}
			const delivered = await target.deliver(pushed.message);
			return { status: delivered.delivered ? "applied" : "deferred", runId, method: delivered.method };
		},
		subscribe(listener: (count: number) => void) {
			listeners.add(listener);
			listener(pending());
			return () => listeners.delete(listener);
		},
		notify,
	};
}

export type LiveSessions = ReturnType<typeof createLiveSessions>;
export type LiveSession = ReturnType<LiveSessions["open"]>;
