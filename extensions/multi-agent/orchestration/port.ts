/**
 * 编排真相层的端口（B0）。**只暴露我们自己的 DTO**，上游类型不出这个文件。
 *
 * 为什么存在：上游 `@earendil-works/pi-durable` 给的是「记录 / 任务 / 文档」原语，没有「派发」这个概念。
 * 一次派发的相位、恢复策略、准入、幂等键都是我们的事；散在调用方就等于把换后端的成本摊到全仓。
 *
 * 边界与契约（评审逐条盯过的几条）：
 * - **判定只认 `phase`**：上游 `taskStatus`（pending/running/waiting/terminal…）只作展示字段，
 *   不参与恢复决策——上游改词表不该改变我们的行为。
 * - **调用方的 `runId` 就是我们的 `RunId`**：`input.runId` 落进 task input，投影与查询都用它；
 *   上游 task id 只在本文件内部用于排序，不外泄（否则 B1 的幂等键会两套）。
 * - **存储不可用时不许静默**：open 失败后所有读写都抛 `StorageReadOnlyError`，
 *   调用方不可能拿到「空结果」而误以为无事可做（§5.14：不许假装首装）。
 * - **seq 闸**：`recover()` 消费 `checkSeqChain()` 的结论；B0 由调用方传入判定（B1 读回 entries 后自动算）。
 * - 端口方法名是我们的；与上游的映射写在每个实现上方，避免下一个实现者去调不存在的方法。
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { Harness, createRegistry, defineExtension } from "@earendil-works/pi-durable";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import { DispatchTask, type DispatchInput, type DispatchResult } from "./dispatch-task.js";

export type RunId = string;

/** 我们的相位词表。`awaiting` 是**非终态**（对齐 A2A 的 input-required），不写终态回执。 */
export type RunPhase = "prepared" | "fenced" | "admitted" | "launched" | "awaiting" | "settled";

export interface RunProjection {
	readonly runId: RunId;
	readonly phase: RunPhase;
	readonly attemptId: string;
	/** 上游词表，**仅供展示/排障**；任何业务判断都用 phase。 */
	readonly displayStatus: string;
	/** 本进程第一次见到这个 run 的时间（不是"最近更新"，重开后统一重置）。 */
	readonly firstSeenAt: number;
}

export interface Page<T> {
	readonly items: readonly T[];
	readonly next?: string;
}

export interface RecoveryDecision {
	readonly runId: RunId | "*";
	readonly phase: RunPhase | "unknown";
	readonly action: "resume" | "settle-interrupted" | "keep-awaiting" | "none";
	readonly reason: string;
}

export interface OpenOptions {
	/** 存储根目录（JSONL 后端）。测试必须传临时目录。 */
	readonly storageRoot: string;
	/** 打开后是否立即启用调度；默认 false（必须先 inspectLive → recover 再 resume）。 */
	readonly paused?: boolean;
}

/** 存储层不可用（打不开 / 日志不完整）。抛出而不是返回空结果：空结果会被当成"没事"。 */
export class StorageReadOnlyError extends Error {
	readonly reason: string;
	constructor(reason: string) {
		super(`storage-readonly: ${reason}`);
		this.name = "StorageReadOnlyError";
		this.reason = reason;
	}
}

export interface OrchestrationPort {
	/** 映射上游 `Harness.open`：打开存储并装载任务，**不**启用调度。重复 open 直接抛错（避免泄漏旧 harness）。 */
	open(options: OpenOptions): Promise<void>;
	/** 映射上游 `harness.inspect()`。 */
	inspectLive(): Promise<{ readonly scheduling: "paused" | "running" | "closing"; readonly runs: readonly RunProjection[] }>;
	/**
	 * 按相位给出恢复决策。**必须在 resume() 之前调用**：scheduling 已是 running 时直接抛错，
	 * 因为调度器会抢在足迹判定之前重进 handler（等于重复执行）。
	 */
	recover(options?: { readonly logIncomplete?: string }): Promise<readonly RecoveryDecision[]>;
	/** 映射上游 `harness.resume()`。 */
	resume(): void;
	close(): Promise<void>;
	dispatch(input: DispatchInput): Promise<RunId>;
	getRun(runId: RunId): Promise<RunProjection | undefined>;
	scanRuns(limit: number, cursor?: string): Promise<Page<RunProjection>>;
	/** 只读原因（undefined = 可写）。 */
	readOnly(): string | undefined;
}

// `@earendil-works/chord` 的 Context 与 `pi-ai` 的 Models 是 pi-durable 的**传递**依赖，顶层解析不到，
// 所以类型从 API 自己推导（`Parameters<typeof Harness.open>`），不 import 不存在的包，也不用 `as never`
// （`never` 能赋给任何类型，B1 换真 Context 时签名错了也不会报错）。
// Context 目前只被读 `abortSignal`，空对象读作"没有取消信号"；`undefined` 会直接抛（实测）。
// B1 替换点：这两行换成 Pi 的 ctx 与真实 models。
const portContext = {} as unknown as Parameters<typeof Harness.open>[2];
const modelsStub = {} as unknown as Parameters<typeof Harness.open>[1]["models"];

/** task input 是 JsonValue；我们只认其中的 `runId` 字符串，其余形状一律回退到上游 id。 */
function runIdOf(input: unknown, taskId: number | string): string {
	if (input !== null && typeof input === "object" && !Array.isArray(input)) {
		const value = (input as { runId?: unknown }).runId;
		if (typeof value === "string" && value.length > 0) return value;
	}
	return String(taskId);
}

/**
 * 存储根的跨进程占用锁（F2）。
 *
 * 为什么必须：`openNodeJsonlStorage` **没有任何锁**（上游 jsonl/node 无 lock/O_EXCL），
 * 而 port 的 "already open" 闸只是闭包变量——多 tab / 双 worktree 会双开同一根，
 * B1 双写真实派发之后就是重复派发与日志交叉写。
 * 只有"活主"才拦：同一 storageRoot 上 pid 还活着 → 降级只读；死主的锁直接接管（否则崩溃后永远开不了）。
 */
interface OwnerLock {
	pid: number;
	hostname: string;
	startedAt: number;
	token: string;
}

function readLock(path: string): OwnerLock | undefined {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<OwnerLock>;
		if (typeof parsed.pid !== "number" || typeof parsed.hostname !== "string") return undefined;
		return {
			pid: parsed.pid,
			hostname: parsed.hostname,
			startedAt: Number(parsed.startedAt ?? 0),
			token: typeof parsed.token === "string" ? parsed.token : "",
		};
	} catch {
		return undefined;
	}
}

function aliveOnThisHost(lock: OwnerLock): boolean {
	if (lock.hostname !== hostname()) return false; // 别的机器上的锁：本机无法判活，按"可能活着"处理更安全
	try {
		process.kill(lock.pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** 返回 heldBy：活主 pid；undefined 表示已取得锁（或死主被接管）。 */
export function acquireOwnerLock(storageRoot: string, token: string): number | undefined {
	mkdirSync(storageRoot, { recursive: true });
	const path = join(storageRoot, "owner.lock");
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			writeFileSync(
				path,
				`${JSON.stringify({ pid: process.pid, hostname: hostname(), startedAt: Date.now(), token } satisfies OwnerLock)}\n`,
				{
					flag: "wx",
				},
			);
			return undefined;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "EEXIST") throw error;
			const lock = readLock(path);
			if (!lock) {
				rmSync(path, { force: true }); // 坏锁（半写）：接管
				continue;
			}
			// 只有"同一个实例重入"才放行：同 pid 不同实例（一个进程里开两个 port、或测试里连开两次）
			// 必须判占用，否则 F2 的跨进程防护会被"同进程"这个特例打穿。
			if (lock.pid === process.pid && lock.token === token) return undefined;
			if (aliveOnThisHost(lock) || lock.hostname !== hostname()) return lock.pid;
			rmSync(path, { force: true }); // 死主：接管
		}
	}
	return undefined;
}

function releaseOwnerLock(storageRoot: string, token: string): void {
	const path = join(storageRoot, "owner.lock");
	const lock = readLock(path);
	// 只释放"自己那把"：别人的活锁不能被我们 close() 顺手删掉
	if (lock && lock.token === token) rmSync(path, { force: true });
}

/** 相位：只从 checkpoint 取；terminal 一律 settled。 */
function phaseOf(state: { status: string; checkpoint?: unknown; outcome?: { status?: string } }): RunPhase {
	if (state.status === "terminal") return "settled";
	const phase = (state.checkpoint as { phase?: RunPhase } | undefined)?.phase;
	return phase ?? "prepared";
}

/** 把上游 inspection 投影成我们的 DTO；排序用上游 task id（runId 由调用方给，可能是任意字符串）。 */
async function projectRuns(harness: Harness, firstSeen: Map<string, number>): Promise<readonly RunProjection[]> {
	const inspection = await harness.inspect(portContext);
	const now = Date.now();
	const rows = inspection.tasks.map((task) => {
		const record = task.record;
		const key = runIdOf(record.input, record.id);
		if (!firstSeen.has(key)) firstSeen.set(key, now);
		return {
			row: {
				runId: key,
				phase: phaseOf(record.state as never),
				attemptId: (record.state as never as { checkpoint?: { attemptId?: string } }).checkpoint?.attemptId ?? "unknown",
				displayStatus: record.state.status,
				firstSeenAt: firstSeen.get(key) ?? now,
			} satisfies RunProjection,
			sortKey: Number(record.id),
		};
	});
	return rows.sort((a, b) => a.sortKey - b.sortKey).map((r) => r.row);
}

/** 恢复决策：只认 phase；上游 outcome.status==="faulted" 视为需要人工（不许当可重派）。 */
function decideRecovery(run: RunProjection, state: { outcome?: { status?: string } } | undefined): RecoveryDecision {
	if (state?.outcome?.status === "faulted") {
		return { runId: run.runId, phase: run.phase, action: "none", reason: "task-faulted-needs-human" };
	}
	switch (run.phase) {
		case "settled":
			return { runId: run.runId, phase: run.phase, action: "none", reason: "terminal" };
		case "awaiting":
			return { runId: run.runId, phase: run.phase, action: "keep-awaiting", reason: "未答问题仍在" };
		case "launched":
			return { runId: run.runId, phase: run.phase, action: "settle-interrupted", reason: "owner-exited-after-launch" };
		case "admitted":
			return { runId: run.runId, phase: run.phase, action: "resume", reason: "may-have-run-empty" };
		case "prepared":
		case "fenced":
			return { runId: run.runId, phase: run.phase, action: "resume", reason: "no-side-effect-yet" };
	}
}

export function createOrchestrationPort(): OrchestrationPort {
	const instanceToken = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
	let harness: Harness | undefined;
	let scheduling: "paused" | "running" | "closing" = "paused";
	let readOnlyReason: string | undefined;
	let storageRoot: string | undefined;
	const firstSeen = new Map<string, number>();

	const requireWritable = (): Harness => {
		if (readOnlyReason !== undefined) throw new StorageReadOnlyError(readOnlyReason);
		if (!harness) throw new Error("port not open");
		return harness;
	};

	return {
		async open(options) {
			if (harness) throw new Error("port already open: close() before reopening");
			readOnlyReason = undefined;
			storageRoot = options.storageRoot;
			const heldBy = acquireOwnerLock(options.storageRoot, instanceToken);
			if (heldBy !== undefined) {
				// 另一个活进程正在用这个根：只读观测，绝不双开（B1 双写后会变成重复派发）
				readOnlyReason = `held by live pid ${heldBy}`;
				scheduling = "paused";
				return;
			}
			let storage;
			try {
				storage = await openNodeJsonlStorage(options.storageRoot, portContext);
			} catch (error) {
				readOnlyReason = error instanceof Error ? error.message : String(error);
				releaseOwnerLock(options.storageRoot, instanceToken);
				scheduling = "paused";
				return;
			}
			// 自定义 task 必须 install 到 registry：createRegistry() 只含内置任务，
			// 未注册的 kind 会被调度器判 blocked 并**静默跳过**（实测：任务永远 pending，不报错）。
			const registry = createRegistry();
			registry.install(defineExtension({ name: "orchestration", tasks: [DispatchTask] }));
			harness = await Harness.open(storage, { models: modelsStub, registry }, portContext);
			scheduling = "paused";
			if (options.paused === false) harness.resume();
		},

		async inspectLive() {
			return { scheduling, runs: await projectRuns(requireWritable(), firstSeen) };
		},

		async recover(options) {
			const h = requireWritable();
			if (scheduling === "running") {
				throw new Error("recover() must run before resume(): scheduler would re-enter handlers before footprint checks");
			}
			// 日志不完整时一律禁止恢复/重派（§5.14 硬规矩）。B0 由调用方传判定，B1 读回 entries 后自动算。
			if (options?.logIncomplete !== undefined) {
				return [{ runId: "*", phase: "unknown", action: "none", reason: `log-incomplete: ${options.logIncomplete}` }];
			}
			const runs = await projectRuns(h, firstSeen);
			const inspection = await h.inspect(portContext);
			const outcomes = new Map(
				inspection.tasks.map((task) => [runIdOf(task.record.input, task.record.id), task.record.state] as const),
			);
			return runs.map((run) => decideRecovery(run, outcomes.get(run.runId) as { outcome?: { status?: string } } | undefined));
		},

		resume() {
			if (readOnlyReason !== undefined) throw new StorageReadOnlyError(readOnlyReason);
			if (!harness) throw new Error("port not open");
			harness.resume();
			scheduling = "running";
		},

		async close() {
			if (harness) {
				await harness.close(portContext);
				harness = undefined;
			}
			if (storageRoot !== undefined) releaseOwnerLock(storageRoot, instanceToken);
			scheduling = "closing";
		},

		async dispatch(input) {
			// 只读判定必须在 requireHarness 之前：存储没打开时 harness 是 undefined，
			// 先抛 "port not open" 会把"存储坏了"这个真实原因盖掉。
			const h = requireWritable();
			return h
				.commit(async (tx) => {
					const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
					await tx.createTask(DispatchTask, input, {
						ownership: { kind: "conversation" },
						conversationId: conversation.id,
					});
					// 返回调用方自己的 runId（幂等键），不是上游 task id
					return { runId: input.runId };
				}, portContext)
				.then((out) => out.runId);
		},

		async getRun(runId) {
			const runs = await projectRuns(requireWritable(), firstSeen);
			return runs.find((run) => run.runId === runId);
		},

		async scanRuns(limit, cursor) {
			const runs = await projectRuns(requireWritable(), firstSeen);
			const from = cursor ? Number(cursor) : 0;
			const items = runs.slice(from, from + limit);
			const next = from + limit < runs.length ? String(from + limit) : undefined;
			return next === undefined ? { items } : { items, next };
		},

		readOnly() {
			return readOnlyReason;
		},
	};
}

export type { DispatchInput, DispatchResult };
