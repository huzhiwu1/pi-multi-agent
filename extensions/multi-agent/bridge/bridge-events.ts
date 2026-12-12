import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentName, RunResult, ModelChoice } from "../core/types.js";
import { cancellationReason } from "./termination.js";
import type { CostLedger, CostVector } from "../store/cost.js";

export interface BridgeEvent {
	schemaVersion: 1;
	eventId: string;
	traceId: string;
	batchId: string;
	taskId: string;
	runId: string;
	attemptId: string;
	seq: number;
	time: string;
	type: "started" | "progress" | "steer" | "attempt-ended";
	payload: {
		agent?: AgentName;
		label?: string;
		/** 实际生效的传输；页脚用它标“可插话/不可插话”，缺省则宁可不标也不猜。 */
		transport?: "sdk-qoder" | "app-server";
		/** 实际传给 CLI 的档位（没设就是 undefined，由 UI 标注「CLI 默认」） */
		model?: string;
		effort?: string;
		/** 实际使用的 profile 名（多账户时区分是哪个账户在跑） */
		profile?: string;
		text?: string;
		/** 原样保留插话文本；tools 是投递成功时的工具计数基线。 */
		steerText?: string;
		tools?: number;
		status?: string;
		cancelReason?: string;
		durationMs?: number;
		cost?: CostVector;
	};
}
export function createBridgeEvents(costs: CostLedger, onFailure: () => void = () => {}) {
	let healthy = true;
	const listeners = new Set<(event: BridgeEvent) => unknown>();
	// UI 只有 runId；活跃 attempt 在这里解析，避免把事件文件路径与 attemptId 泄漏给命令层。
	const activeAttempts = new Map<
		string,
		{
			attemptId: string;
			emit: (type: BridgeEvent["type"], payload: BridgeEvent["payload"]) => BridgeEvent | undefined;
		}
	>();
	const fail = () => {
		healthy = false;
		onFailure();
	};
	const notify = (event: BridgeEvent) => {
		// A subscriber never runs on the runner's call stack. Progress is coalesced per attempt.
		for (const listener of listeners) {
			const key = event.type === "progress" ? `${event.attemptId}:progress` : event.eventId;
			const pending = deliveries.get(listener) ?? new Map<string, BridgeEvent>();
			if (!deliveries.has(listener)) {
				deliveries.set(listener, pending);
				setImmediate(() => {
					deliveries.delete(listener);
					if (!listeners.has(listener)) return;
					for (const item of pending.values()) {
						try {
							void Promise.resolve(listener(item)).catch(() => {});
						} catch {
							/* UI is optional */
						}
					}
				});
			}
			pending.set(key, event);
		}
	};
	const deliveries = new Map<(event: BridgeEvent) => unknown, Map<string, BridgeEvent>>();
	function start(args: {
		runId: string;
		runDir: string;
		batchId?: string;
		agent: AgentName;
		label: string;
		/** 实际生效的传输：页脚据此说「可插话 / 不可插话」，不猜。 */
		transport?: RunResult["transport"];
		/** 档位与 profile：只用于 UI 展示（页脚/看板），不影响执行 */
		modelSpec?: ModelChoice;
		profileName?: string;
	}) {
		const attemptId = randomUUID();
		let seq = 0,
			ended = false;
		const emit = (type: BridgeEvent["type"], payload: BridgeEvent["payload"]): BridgeEvent | undefined => {
			const event: BridgeEvent = {
				schemaVersion: 1,
				eventId: randomUUID(),
				traceId: args.batchId ?? args.runId,
				batchId: args.batchId ?? args.runId,
				taskId: args.runId,
				runId: args.runId,
				attemptId,
				seq: ++seq,
				time: new Date().toISOString(),
				type,
				payload,
			};
			try {
				mkdirSync(args.runDir, { recursive: true });
				appendFileSync(join(args.runDir, "bridge-events.jsonl"), `${JSON.stringify(event)}\n`);
			} catch {
				fail();
				return undefined;
			}
			return event;
		};
		const startEvent = healthy
			? emit("started", {
					agent: args.agent,
					label: args.label,
					transport: args.transport,
					model: args.modelSpec?.model,
					effort: args.modelSpec?.effort,
					profile: args.profileName,
				})
			: undefined;
		if (startEvent) notify(startEvent);
		const activeAttempt = { attemptId, emit };
		activeAttempts.set(args.runId, activeAttempt);
		return {
			attemptId,
			progress(text: string, tools?: number) {
				if (!ended && healthy) {
					const event = emit("progress", { text: text.slice(0, 200), tools });
					if (event) notify(event);
				}
			},
			end(result: RunResult): boolean {
				// A repeated callback must not publish another terminal event or settle cost twice.
				if (ended) return healthy;
				ended = true;
				// 重试可能已登记同 runId 的新 attempt，旧 attempt 收尾不能把它摘掉。
				if (activeAttempts.get(args.runId) === activeAttempt) activeAttempts.delete(args.runId);
				if (!startEvent) return false;
				const reason = result.cancelReason ?? cancellationReason(result.status);
				if (reason !== undefined) result.cancelReason = reason;
				const event = emit("attempt-ended", {
					...(reason === undefined ? {} : { cancelReason: reason }),
					status: result.status,
					durationMs: result.durationMs,
					cost: { tokens: { ...result.usage }, credits: result.credits ?? 0, attempts: 1 },
				});
				if (!event) return false;
				// 不再落 attempts.json：它是本文件刚 append 的那条事实的**副本**（同一条 attempt-ended），
				// 删除后 metrics 只读 bridge-events.jsonl，不再有"两份证据需要去重"的问题。
				// 顺带去掉一个按 runId 增长的模块级 Map（无上限缓存）。
				// Subscribers can read the receipt and cost as soon as they observe the terminal event.
				costs.settle(attemptId, args.runId, result);
				notify(event);
				return healthy;
			},
		};
	}
	return {
		start,
		steer(runId: string, text: string, tools?: number): boolean {
			const attempt = activeAttempts.get(runId);
			if (!attempt || !healthy) return false;
			// steer 只需持久化，不能 notify：看板订阅者把非 started/progress 事件视作终态。
			return attempt.emit("steer", { steerText: text, tools }) !== undefined;
		},
		healthy: () => healthy,
		subscribe(listener: (event: BridgeEvent) => unknown) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
				deliveries.delete(listener);
			};
		},
	};
}
export type BridgeEvents = ReturnType<typeof createBridgeEvents>;
