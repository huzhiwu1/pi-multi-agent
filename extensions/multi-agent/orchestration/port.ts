/**
 * 编排真相层的端口（B0）。
 *
 * 存在的理由：上游 `@earendil-works/pi-durable` 提供的是「记录 / 任务 / 文档」原语，但它没有
 * 「派发」这个概念——一次派发的相位、恢复策略、并发准入都是我们的事。把这些散在调用方会让
 * 换后端时改到业务代码，所以只在这里出现一个接口。
 *
 * 边界与契约：
 * - 端口只暴露我们自己的 DTO（RunId / RunProjection / RunReceipt / Page / Watch），
 *   不泄漏上游的 TaskId / Tx / Harness / EntryRecord / Context——否则换后端要改全部调用方。
 * - 上游真实入口与我们的名字不同（评审实测）：`open({paused:true})` → `Harness.open`；
 *   `inspectLive()` → `harness.inspect()`；`resume()` → `harness.resume()`；`recover()` 上游没有，是我们自己写的。
 * - 存储根可注入：B1 要按天轮换 root，测试也要能指到临时目录（绝不能写真实的 ~/.pi/agent/codex-runs）。
 */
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
	/** 上游 task 状态的原样透出，便于排障；业务判断只认 phase。 */
	readonly taskStatus: string;
	readonly updatedAt: number;
}

export type RunTerminalStatus = "done" | "blocked" | "failed" | "stalled" | "cancelled";

export interface RunReceipt {
	readonly runId: RunId;
	readonly status: RunTerminalStatus;
	readonly reason?: string;
}

export interface Page<T> {
	readonly items: readonly T[];
	readonly next?: string;
}

/** 恢复决策：B0 只做判定（谁需要 settle、谁可以重派），不落终态；B1 才接结算。 */
export interface RecoveryDecision {
	readonly runId: RunId;
	readonly phase: RunPhase;
	readonly action: "resume" | "settle-interrupted" | "keep-awaiting" | "none";
	readonly reason: string;
}

export interface OpenOptions {
	/** 存储根目录（JSONL 后端）。测试必须传临时目录。 */
	readonly storageRoot: string;
	/** 打开后不启用调度，等 recover() 走完再 resume()；默认 true。 */
	readonly paused?: boolean;
}

export interface OrchestrationPort {
	/** 打开存储并装载任务；**不**启用调度（等价于上游 open + openTasks 后仍 paused）。 */
	open(options: OpenOptions): Promise<void>;
	/** 读当前状态（上游 inspect 的投影）。 */
	inspectLive(): Promise<{ readonly scheduling: "paused" | "running" | "closing"; readonly runs: readonly RunProjection[] }>;
	/** 按相位给出恢复决策；必须在 resume() 之前调用，否则调度器会抢跑重进 handler。 */
	recover(): Promise<readonly RecoveryDecision[]>;
	/** 启用调度。 */
	resume(): void;
	close(): Promise<void>;
	/** 派发一次假任务（B0 没有真实 spawn）。 */
	dispatch(input: DispatchInput): Promise<RunId>;
	getRun(runId: RunId): Promise<RunProjection | undefined>;
	scanRuns(limit: number, cursor?: string): Promise<Page<RunProjection>>;
	/** 只读原因（undefined = 可写）。 */
	readOnly(): string | undefined;
}

// `@earendil-works/chord` 的 Context 与 `pi-ai` 的 Models 是 pi-durable 的**传递**依赖，
// 顶层解析不到；B0 只用到 Context 的 abortSignal（可空）与 Models 的生成路径（不触发），
// 所以用空值占位而不新增第二个直接依赖。B1 接真实派发时由 Pi 的 ctx 与真实 models 替换。
const portContext = {} as never;
const modelsStub = {} as never;

export function createOrchestrationPort(): OrchestrationPort {
	let harness: Harness | undefined;
	let scheduling: "paused" | "running" | "closing" = "paused";
	let storageClosed = false;
	// 存储打不开时不许"假装首装"（会把历史当新库覆盖）：进只读、拒绝新派发，并保留原因给调用方展示。
	let readOnlyReason: string | undefined;
	const runIds = new Map<string, number>(); // taskId → 首次见到它的时间（稳定排序用）

	const requireHarness = (): Harness => {
		if (!harness) throw new Error("port not open");
		return harness;
	};

	const project = async (): Promise<readonly RunProjection[]> => {
		const h = requireHarness();
		if (readOnlyReason !== undefined) return [];
		const inspection = await h.inspect(portContext);
		scheduling = inspection.scheduling;
		const now = Date.now();
		return inspection.tasks
			.map((task) => {
				const record = task.record;
				const checkpoint = record.state.status === "terminal" ? undefined : record.state.checkpoint;
				const phase = (checkpoint as { phase?: RunPhase } | undefined)?.phase ?? "settled";
				const attemptId = (checkpoint as { attemptId?: string } | undefined)?.attemptId ?? "unknown";
				const key = String(record.id);
				if (!runIds.has(key)) runIds.set(key, now);
				return {
					runId: key,
					phase,
					attemptId,
					taskStatus: record.state.status,
					updatedAt: runIds.get(key) ?? now,
				} satisfies RunProjection;
			})
			.sort((a, b) => Number(a.runId) - Number(b.runId));
	};

	return {
		async open(options) {
			readOnlyReason = undefined;
			let storage;
			try {
				storage = await openNodeJsonlStorage(options.storageRoot, portContext);
			} catch (error) {
				readOnlyReason = error instanceof Error ? error.message : String(error);
				scheduling = "paused";
				return;
			}
			// 自定义 task 必须 install 到 registry：createRegistry() 只有内置任务，
			// 未注册的 kind 会被调度器判 blocked 并**静默跳过**（实测：任务永远停在 pending，不报错）。
			const registry = createRegistry();
			registry.install(defineExtension({ name: "orchestration", tasks: [DispatchTask] }));
			// 上游 open 只在返回后仍是 paused；resume 由我们显式触发（顺序见 §5.15/§7 B0）。
			harness = await Harness.open(storage, { models: modelsStub, registry }, portContext);
			scheduling = "paused";
			storageClosed = false;
			if (options.paused === false) harness.resume();
		},

		async inspectLive() {
			const runs = await project();
			return { scheduling, runs };
		},

		async recover() {
			// 只看相位，不重跑：launched 之后崩溃的，一律判 interrupted（是否重派由人决定）。
			const runs = await project();
			return runs.map((run) => {
				if (run.taskStatus === "terminal")
					return { runId: run.runId, phase: run.phase, action: "none", reason: "terminal" } as const;
				if (run.taskStatus === "waiting")
					return { runId: run.runId, phase: run.phase, action: "keep-awaiting", reason: "waiting-on-dependency" } as const;
				if (run.phase === "launched" || run.phase === "awaiting") {
					return {
						runId: run.runId,
						phase: run.phase,
						action: "settle-interrupted",
						reason: "owner-exited-after-launch",
					} as const;
				}
				return { runId: run.runId, phase: run.phase, action: "resume", reason: "no-side-effect-yet" } as const;
			});
		},

		resume() {
			requireHarness().resume();
			scheduling = "running";
		},

		/** 只读原因（undefined = 可写）。存储 open 失败或日志不完整时由 open()/recover() 置位。 */
		readOnly(): string | undefined {
			return readOnlyReason;
		},

		async close() {
			if (!harness || storageClosed) return;
			await harness.close(portContext);
			storageClosed = true;
			harness = undefined;
			scheduling = "closing";
		},

		async dispatch(input) {
			// 只读判定必须在 requireHarness 之前：存储没打开时 harness 是 undefined，
			// 先抛 "port not open" 会把"存储坏了"这个真实原因盖掉。
			if (readOnlyReason !== undefined) throw new Error(`refused: storage-readonly (${readOnlyReason})`);
			const h = requireHarness();
			return h
				.commit(async (tx) => {
					const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
					const id = await tx.createTask(DispatchTask, input, {
						ownership: { kind: "conversation" },
						conversationId: conversation.id,
					});
					return { runId: String(id) };
				}, portContext)
				.then((out) => out.runId);
		},

		async getRun(runId) {
			const runs = await project();
			return runs.find((run) => run.runId === runId);
		},

		async scanRuns(limit, cursor) {
			const runs = await project();
			const from = cursor ? Number(cursor) : 0;
			const items = runs.slice(from, from + limit);
			const next = from + limit < runs.length ? String(from + limit) : undefined;
			return next === undefined ? { items } : { items, next };
		},
	};
}

export type { DispatchInput, DispatchResult };
