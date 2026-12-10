/**
 * 派发准入调度：控制并发、排队、按 quotaGroup 冷却与退避。
 *
 * 三条不变量（改动前先读）：
 * 1. **并发是"自适应"的**：连续干净完成才升，出现限流/传输失败就减半——目标是压住 429，而不是跑满。
 * 2. **冷却与封锁都带时限**：`blocked` 曾经是永久 true，一次额度耗尽就会让本进程再也派发不出去
 *    （实测只能重启 Pi），所以现在一律用 `until` 表达冷却，到点自动解封。
 * 3. **排队超时是显式的**：等了 `queueTimeoutMs` 还没轮上就抛 `AdmissionError("queue-timeout")`，
 *    让上层能回显"为什么没跑"，而不是静静挂着。
 */
import type { RunResult } from "../core/types.js";
import type { Lease, SharedLeases } from "./leases.js";

export class AdmissionError extends Error {
	constructor(public code: "queue-full" | "queue-timeout" | "aborted" | "scheduler-stopped") {
		super(code);
	}
}
export interface Feedback {
	rateLimited?: boolean;
	transport?: boolean;
	quotaExhausted?: boolean;
	retryAfterMs?: number;
}
export function retryAfterMs(value: unknown, now = Date.now()): number | undefined {
	if (typeof value !== "string" && typeof value !== "number") return undefined;
	const seconds = Number(value);
	const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(String(value)) - now;
	return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
}
/** Only explicit upstream evidence affects admission; an empty answer alone does not. */
export function failureFeedback(value: unknown): Feedback {
	const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
	const findRetry = (item: unknown): unknown => {
		if (Array.isArray(item)) return item.map(findRetry).find((v) => v !== undefined);
		if (!item || typeof item !== "object") return undefined;
		const obj = item as Record<string, any>;
		return obj.retry_after ?? obj.retryAfter ?? obj.headers?.["retry-after"] ?? findRetry(obj.error) ?? findRetry(obj.item);
	};
	const retry = findRetry(value) ?? text.match(/retry[-_]after["'\s:]+([^\r\n"}\]]+)/i)?.[1];
	return {
		rateLimited: /\b429\b|rate[_ -]?limit|too many requests/i.test(text),
		transport:
			/ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|fetch failed|connection (?:reset|closed)|stream disconnected|transport error/i.test(
				text,
			),
		// qoder 的措辞与 OpenAI 不同（实测二进制里有 `quota exceeded: used …`、`Weekly quota included`），
		// 只认 OpenAI 的话额度失败在 qoder 上会被当成"普通失败"，于是照旧重试三次。
		quotaExhausted:
			/insufficient_quota|quota (?:exhausted|exceeded)|usage limit|credits? (?:exhausted|depleted)|weekly quota|resource package|try again at|purchase more credits|upgrade to pro|hit your (?:usage|rate) limit/i.test(
				text,
			),
		retryAfterMs: retryAfterMs(retry),
	};
}
interface Request {
	cwd?: string;
	quotaGroup: string;
	threadKey?: string;
	signal?: AbortSignal;
	queueTimeoutMs?: number;
}
interface Entry {
	lease?: Lease;
	request: Request;
	start(): void;
	reject(error: AdmissionError): void;
	cleanup(): void;
}
interface Group {
	until: number;
	failures: number;
	backoffs: number;
	blocked: boolean;
}
function selectQueuedEntry(
	queue: Entry[],
	groupFor: (key: string) => Group,
	threads: Set<string>,
	lastGroup: string,
	opts: { now: () => number; leases?: SharedLeases },
	stop: () => void,
): Entry | "stopped" | undefined {
	const now = opts.now;
	const keys = [...new Set(queue.map((e) => e.request.quotaGroup))];
	const pivot = keys.indexOf(lastGroup);
	const ordered = pivot < 0 ? keys : [...keys.slice(pivot + 1), ...keys.slice(0, pivot + 1)];
	for (const key of ordered) {
		const head = queue.find((e) => e.request.quotaGroup === key)!;
		const group = groupFor(key);
		if (group.blocked && group.until <= now()) {
			// 冷却期结束：解封，让这次尝试重新去探一次额度。
			group.blocked = false;
		}
		if (!group.blocked && group.until <= now() && (!head.request.threadKey || !threads.has(head.request.threadKey))) {
			if (opts.leases) {
				try {
					if (!head.request.cwd) throw new Error("Shared admission requires cwd");
					head.lease = opts.leases.acquire({ ...head.request, cwd: head.request.cwd });
					if (!head.lease) continue;
				} catch {
					stop();
					return "stopped";
				}
			}
			return head;
		}
	}
}
export function createScheduler(opts: { maxParallel?: number; now?: () => number; random?: () => number; leases?: SharedLeases } = {}) {
	// 会话级并发上限由调用方（/agent parallel）决定，不再硬性压到 3。
	let ceiling = Math.max(1, Math.floor(opts.maxParallel ?? 3));
	const now = opts.now ?? Date.now;
	const random = opts.random ?? Math.random;
	let effective = Math.min(2, ceiling),
		active = 0,
		clean = 0,
		lastGroup = "",
		stopped = false;
	const queue: Entry[] = [];
	const groups = new Map<string, Group>();
	const threads = new Set<string>();
	let timer: NodeJS.Timeout | undefined;
	const QUOTA_COOLDOWN_MS = 15 * 60_000;
	const groupFor = (key: string) => {
		if (!groups.has(key)) groups.set(key, { until: 0, failures: 0, backoffs: 0, blocked: false });
		return groups.get(key)!;
	};
	function pump() {
		if (timer) clearTimeout(timer);
		timer = undefined;
		if (stopped) return;
		while (active < effective) {
			const selected = selectQueuedEntry(queue, groupFor, threads, lastGroup, { now, leases: opts.leases }, stop);
			if (selected === "stopped") return;
			if (!selected) break;
			queue.splice(queue.indexOf(selected), 1);
			selected.cleanup();
			lastGroup = selected.request.quotaGroup;
			active++;
			if (selected.request.threadKey) threads.add(selected.request.threadKey);
			selected.start();
		}
		// 冷却到期的唤醒必须排上：早先这里排除了 blocked 组，导致额度冷却结束后没人重新 pump，
		// 队首只能等满 queueTimeoutMs 才报 queue-timeout（K8s client-go 的延迟队列同样按最早 readyAt 唤醒）。
		const deadlines = queue
			.map((e) => groupFor(e.request.quotaGroup))
			.filter((g) => g.until > now())
			.map((g) => g.until);
		if (opts.leases && queue.length && active < effective) deadlines.push(now() + 100);
		if (active < effective && deadlines.length)
			timer = setTimeout(pump, Math.min(2_147_483_647, Math.max(1, Math.min(...deadlines) - now())));
	}
	const stop = () => {
		stopped = true;
		if (timer) clearTimeout(timer);
		for (const entry of queue.splice(0)) {
			entry.cleanup();
			entry.reject(new AdmissionError("scheduler-stopped"));
		}
	};
	function observe(key: string, result: Pick<RunResult, "status">, feedback: Feedback = {}) {
		const group = groupFor(key);
		group.failures = feedback.transport ? group.failures + 1 : 0;
		if (feedback.quotaExhausted) {
			// 额度耗尽不能是永久封锁：否则这个进程里该账户再也派发不出去，
			// 每次都要等 300s 才报 queue-timeout（实测踩过，只能重启 Pi）。
			// 用冷却期表达：到点自动解封，期间新增请求仍会排队。
			group.blocked = true;
			group.until = Math.max(group.until, now() + (feedback.retryAfterMs ?? QUOTA_COOLDOWN_MS));
		}
		if (feedback.rateLimited || group.failures >= 2) {
			effective = Math.max(1, Math.floor(effective / 2));
			const delay = feedback.retryAfterMs ?? Math.min(20_000, 5000 * 2 ** Math.min(group.backoffs, 2)) * (1 + random() * 0.2);
			group.until = Math.max(group.until, now() + delay);
			group.backoffs++;
			group.failures = 0;
		}
		if (feedback.rateLimited || feedback.transport || feedback.quotaExhausted || result.status !== "completed") clean = 0;
		else if (++clean >= 10) {
			effective = Math.min(ceiling, effective + 1);
			clean = 0;
		}
	}
	function run<T>(request: Request, work: (lease?: Lease) => Promise<T>): Promise<T> {
		if (request.signal?.aborted) return Promise.reject(new AdmissionError("aborted"));
		if (stopped) return Promise.reject(new AdmissionError("scheduler-stopped"));
		if (queue.length >= 8) return Promise.reject(new AdmissionError("queue-full"));
		return new Promise<T>((resolve, reject) => {
			let expiry: NodeJS.Timeout;
			const remove = (code: "aborted" | "queue-timeout") => {
				const index = queue.indexOf(entry);
				if (index < 0) return;
				queue.splice(index, 1);
				entry.cleanup();
				reject(new AdmissionError(code));
				pump();
			};
			const abort = () => remove("aborted");
			const entry: Entry = {
				request,
				reject,
				cleanup() {
					clearTimeout(expiry);
					request.signal?.removeEventListener("abort", abort);
				},
				start() {
					void (async () => {
						try {
							return await work(entry.lease);
						} finally {
							if (entry.lease && !entry.lease.healthy()) stop();
							try {
								entry.lease?.release();
							} catch {
								stop();
							}
							active--;
							if (request.threadKey) threads.delete(request.threadKey);
							pump();
						}
					})().then(resolve, reject);
				},
			};
			expiry = setTimeout(() => remove("queue-timeout"), request.queueTimeoutMs ?? 300_000);
			request.signal?.addEventListener("abort", abort, { once: true });
			queue.push(entry);
			pump();
		});
	}
	// 供页脚显示"还要等多久"：所有被额度封锁的组里最长的剩余冷却时间。
	const cooling = () => Math.max(0, ...[...groups.values()].filter((g) => g.blocked).map((g) => g.until - now()));
	const setMaxParallel = (value: number) => {
		ceiling = Math.max(1, Math.floor(value));
		effective = Math.min(effective, ceiling);
		// 上调后立刻放一批排队任务，否则要等下一次 pump 定时器。
		pump();
	};
	return { run, observe, stop, cooling, setMaxParallel, snapshot: () => ({ active, queued: queue.length, effective, ceiling, stopped }) };
}
export type Scheduler = ReturnType<typeof createScheduler>;
