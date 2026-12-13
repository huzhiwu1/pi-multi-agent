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
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { Harness, createRegistry, defineExtension, type ConversationId, type Entry } from "@earendil-works/pi-durable";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import { DispatchTask, type DispatchInput, type DispatchResult } from "./dispatch-task.js";
import { readReceiptStatus } from "./reconcile-scan.js";
import { QuestionEntry, foldQuestions, type QuestionFacts, type QuestionPayload, type QuestionFold } from "./question-journal.js";
import { createQuestionLedger } from "./question-ledger.js";
import { readEntriesAcrossDays } from "./journal-days.js";
import { retentionDays } from "./retention.js";

/**
 * 交给 harness 的 entry 必须满足上游 `Entry<D>`（payload 标了 `JsonValue` 约束），
 * 而我们的 payload 是"纯 JSON 结构但没标该类型"，TS 无法直接通过。结构等价、只在这一处断言。
 * 这样"记账"部分（journal/question-journal/entry.ts）才能不依赖 Pi 源码树。
 */
import { DispatchEntry, foldJournal, type DispatchPayload, type FoldResult } from "./journal.js";
import { createSeqStamper } from "./seq.js";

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

export interface IntentFacts {
	readonly runId: string;
	readonly agent?: string;
	readonly briefRef?: string;
	readonly pid?: number;
	readonly attemptId?: string;
}

/**
 * 与 journal.ts 的 settled 载荷同构（单一源原则：不维护第二份字段表）。
 * 只去掉 seq/prevSeq/at（发号器负责）与 kind（按调用点固定）。
 */
export type SettledFacts = Omit<Extract<DispatchPayload, { kind: "settled" }>, "seq" | "prevSeq" | "at" | "kind">;

export interface RecoveryDecision {
	readonly runId: RunId | "*";
	readonly phase: RunPhase | "unknown";
	readonly action: "resume" | "settle-interrupted" | "keep-awaiting" | "none";
	readonly reason: string;
}

export interface OpenOptions {
	/** 存储根目录（JSONL 后端）。测试必须传临时目录。 */
	readonly storageRoot: string;
	/** run 目录根：launched 的 run 要交叉查磁盘回执（回执已写=其实已终结，不该判中断）。 */
	readonly runsDir?: string;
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
	/** 真实派发开始时追加 intent（B1b 在 prepareSpawnPhase 之后调用）。 */
	recordIntent(input: IntentFacts): Promise<void>;
	/** 派发结束时追加 settled（B1b 在写完 receipt 之后调用）。 */
	recordSettled(input: SettledFacts): Promise<void>;
	/** 读回日志并 fold（**恢复决策的唯一输入**；B0 的 task 投影只做演示，不参与判定）。 */
	journalRuns(): Promise<FoldResult>;
	/** 单锁内批量续 seq：一次提问及其取消前题必须同生同死。 */
	recordQuestions(inputs: readonly QuestionFacts[]): Promise<void>;
	/** 锁内确认 open 后才追加 answered；两个会话同时答复只有一个成功。 */
	claimQuestionAnswer(runId: RunId, questionId: string, answer: string): Promise<{ readonly claimed: boolean }>;
	/** 读回提问事实（hydrate 用；与 journalRuns 同一口径：链坏即 log-incomplete）。 */
	journalQuestions(): Promise<QuestionFold>;
}

// chord 的 Context 与 pi-ai 的 Models 是 pi-durable 的传递依赖，顶层解析不到，所以类型从 API 自己推导
// （`Parameters<typeof Harness.open>`）；Context 目前只被读 abortSignal，空对象=没有取消信号（undefined 会直接抛，实测）。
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
			if (lock.pid === process.pid) return undefined;
			// 注意上面的判据是 **pid 而不是 token**：同一进程里的旧锁只可能来自"上一个扩展实例"
			// （/reload 重建模块时旧的 port 往往来不及 close）。按 token 判占用会把用户锁死在只读里
			// ——实测现场：`held by live pid 3054`，而 3054 就是用户自己的 Pi 进程。
			// 同进程真并行开两个 port 只可能是测试/调用方 bug，跨进程防护由下面的 pid 活性判定负责。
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

/** 相位与 attemptId 都只从 checkpoint 取（terminal 一律 settled）；checkpoint 是上游 JsonValue，按形状收窄。 */
type PhaseProjection = { phase: RunPhase; attemptId: string };
function projectPhase(state: { status: string; checkpoint?: unknown; outcome?: { status?: string } }): PhaseProjection {
	const checkpoint = state.checkpoint as { attemptId?: unknown; phase?: RunPhase } | undefined;
	const attemptId = typeof checkpoint?.attemptId === "string" ? checkpoint?.attemptId : "unknown";
	if (state.status === "terminal") return { phase: "settled", attemptId };
	return { phase: checkpoint?.phase ?? "prepared", attemptId };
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
				phase: projectPhase(record.state).phase,
				attemptId: projectPhase(record.state).attemptId,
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
	let storage: Awaited<ReturnType<typeof openNodeJsonlStorage>> | undefined;
	let scheduling: "paused" | "running" | "closing" = "paused";
	let readOnlyReason: string | undefined;
	let storageRoot: string | undefined;
	let runsDir: string | undefined;
	const firstSeen = new Map<string, number>();

	const requireWritable = (): Harness => {
		if (readOnlyReason !== undefined) throw new StorageReadOnlyError(readOnlyReason);
		if (!harness) throw new Error("port not open");
		return harness;
	};

	/** 编排日志的会话 id 是 number（String() 之后 scanEntries 会报 Unknown conversation），落在 sidecar 里。 */
	const conversationFile = (): string => join(storageRoot ?? "", "orchestration.json");

	const readConversationId = (): number | undefined => {
		try {
			const parsed = JSON.parse(readFileSync(conversationFile(), "utf8")) as { conversationId?: unknown };
			// 落盘的是 JSON number（上游 id 的运行时形态），读回来按 branded 类型还原
			return typeof parsed.conversationId === "number" ? parsed.conversationId : undefined;
		} catch {
			return undefined;
		}
	};

	const ensureConversation = async (): Promise<number> => {
		const existing = readConversationId();
		if (existing !== undefined) return existing;
		const h = requireWritable();
		const created = await h.commit(async (tx) => {
			const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
			// 上游 id 是 branded（编译期区分用途），运行时就是 number；sidecar 里只存 number，喂回 appendEntry 的调用点再断言还原（见 appendDispatch 的注释）。
			return { id: conversation.id as unknown as number };
		}, portContext);
		try {
			writeFileSync(conversationFile(), `${JSON.stringify({ conversationId: created.id })}\n`);
		} catch {
			/* sidecar 写不进去不该让派发失败：下次会新建一个会话，日志按会话隔离仍可读 */
		}
		return created.id;
	};

	const readJournalEntries = async () => {
		// 只读实例也要能读：storage 打不开就抛（把"读不到"伪装成"没有内容"是最坏的失败方式）
		if (!storage) throw new Error("port not open");
		const conversationId = readConversationId();
		const root = storageRoot;
		if (conversationId === undefined || !root) return [];
		// 跨天必须一起读：否则"昨天开工今天结算"的 run 看不到 intent，seq 链也会按天重启。
		return readEntriesAcrossDays({
			root,
			days: retentionDays(),
			conversationId,
			current: () => Promise.resolve(storage),
			openDay: (path) => openNodeJsonlStorage(path, portContext),
			context: portContext,
		});
	};

	/**
	 * 追加一条派发事实。
	 *
	 * **串行化**：读日志取链尾 → 盖新号 → 写，这三步之间若插入另一个写者，两者会盖出同一个 seq
	 * （评审点出的隐患），post-hoc 只会表现为 "duplicate" 一条日志损坏。所以整个读-写序列过一把
	 * 进程内互斥锁；跨进程由 owner.lock 的只读降级挡住（第二个进程根本不写）。
	 */
	let appendQueue: Promise<unknown> = Promise.resolve();
	const withAppendLock = <T>(work: () => Promise<T>): Promise<T> => {
		const next = appendQueue.then(work, work);
		appendQueue = next.catch(() => undefined); // 前一个失败不堵后面的写
		return next;
	};

	const appendDispatch = (input: Omit<DispatchPayload, "seq" | "prevSeq" | "at"> & { kind: "intent" | "settled" }): Promise<void> =>
		withAppendLock(async () => {
			const h = requireWritable();
			// 只读一次：读两次会让"判定是否损坏"与"取链尾"看到不同快照（评审点过）
			const entries = await readJournalEntries();
			const folded = foldJournal(entries);
			if (folded.status !== "ok") {
				// 日志已经坏了：继续写只会扩大损坏面，交给对账（§5.14 禁止在这种情况下推进相位）
				throw new Error(`refused: log-incomplete (${folded.reason})`);
			}
			const last = entries
				.filter((item): item is { kind: unknown; data: DispatchPayload } => item.kind === DispatchEntry.kind)
				.map((item) => item.data)
				.filter((payload) => payload.runId === input.runId)
				.at(-1);
			const stamper = createSeqStamper(last ? { seq: last.seq, prevSeq: last.prevSeq } : undefined);
			const envelope = stamper.stamp();
			const payload = { ...input, seq: envelope.seq, prevSeq: envelope.prevSeq, at: Date.now() } as DispatchPayload;
			// 断言边界：entry.ts 的 EntryDefinition 与上游 Entry<D> 结构等价但 is 谓词不同（见其模块头）；conversationId 同理，sidecar 只存 number，这里还原 branded。
			const conversationId = (await ensureConversation()) as unknown as ConversationId;
			await h.commit(async (tx) => {
				await tx.appendEntry(DispatchEntry as unknown as Entry<DispatchPayload>, conversationId, { data: payload });
			}, portContext);
		});

	const questionLedger = createQuestionLedger({
		withAppendLock,
		readLedger: async () => {
			// 读并折叠账本；harness 类型留在本文件
			const entries = await readJournalEntries();
			const folded = foldQuestions(entries);
			const payloads = entries.filter((item) => item.kind === QuestionEntry.kind).map((item) => item.data as QuestionPayload);
			const base = { status: folded.status, questions: folded.status === "ok" ? folded.questions : [], payloads };
			return folded.status === "ok" ? base : { ...base, reason: folded.reason };
		},
		appendFacts: async (payloads) => {
			const handler = requireWritable();
			// 断言理由与 appendDispatch 同：QuestionEntry 是本地 EntryDefinition，conversationId 是 sidecar 还原出的 number。
			const conversationId = (await ensureConversation()) as unknown as ConversationId;
			await handler.commit(async (tx) => {
				for (const payload of payloads)
					await tx.appendEntry(QuestionEntry as unknown as Entry<QuestionPayload>, conversationId, { data: payload });
			}, portContext);
		},
	});

	return {
		async open(options) {
			if (harness) throw new Error("port already open: close() before reopening");
			readOnlyReason = undefined;
			storageRoot = options.storageRoot;
			runsDir = options.runsDir;
			const heldBy = acquireOwnerLock(options.storageRoot, instanceToken);
			if (heldBy !== undefined) {
				// 另一个活进程正在用这个根：只读观测，绝不双开（B1 双写后会变成重复派发）
				readOnlyReason = `held by live pid ${heldBy}`;
				scheduling = "paused";
				// 只读实例**仍要打开存储**：否则 readJournalEntries 抛 "port not open" → 提问 hydrate
				// 永久 reject → 第二个 Pi 的 footer 永远 0 待答、blocked 的新 run 被判 failed（评审实测路径）。
				// 读日志不违反单写者：写入口仍由 owner.lock 挡住（scheduling=paused + requireWritable）。
				try {
					storage = await openNodeJsonlStorage(options.storageRoot, portContext);
				} catch (error) {
					readOnlyReason = `read-only, storage unreadable: ${error instanceof Error ? error.message : String(error)}`;
				}

				return;
			}
			try {
				storage = await openNodeJsonlStorage(options.storageRoot, portContext);
			} catch (error) {
				readOnlyReason = error instanceof Error ? error.message : String(error);
				releaseOwnerLock(options.storageRoot, instanceToken);
				scheduling = "paused";
				return;
			}
			// 自定义 task 必须 install 到 registry：createRegistry() 只含内置任务，未注册的 kind 会被调度器判 blocked 并静默跳过（实测：任务永远 pending，不报错）。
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
			// **日志优先**（B2）：一旦日志被用过（sidecar 存在），它就是这个存储根的唯一真相。两种成因必须分开（评审 S1）：sidecar 存在但没有条目 = 日志被剪/丢 → 报损坏，不能"看起来为空"就回退 task 投影（等于用不可信来源恢复）。
			const journal = await foldJournal(await readJournalEntries());
			if (journal.status === "log-incomplete") {
				return [{ runId: "*", phase: "unknown", action: "none", reason: `log-incomplete: ${journal.reason}` }];
			}
			const journalUsed = existsSync(conversationFile());
			if (!journalUsed) {
				// 迁移前的老存储根：没有日志可用，只能退回 task 投影（这条路径不改老行为）
				const runs = await projectRuns(h, firstSeen);
				const inspection = await h.inspect(portContext);
				const outcomes = new Map(
					inspection.tasks.map((task) => [runIdOf(task.record.input, task.record.id), task.record.state] as const),
				);
				return runs.map((run) => decideRecovery(run, outcomes.get(run.runId) as { outcome?: { status?: string } } | undefined));
			}
			if (journal.runs.length === 0) {
				return [
					{
						runId: "*",
						phase: "unknown",
						action: "none",
						reason: "log-incomplete: journal empty but sidecar exists (pruned or lost)",
					},
				];
			}
			const projection = await projectRuns(h, firstSeen);
			const projected = new Map(projection.map((run) => [run.runId, run] as const));
			const decisions: RecoveryDecision[] = journal.runs.map((run) => {
				if (run.phase === "settled")
					return {
						runId: run.runId,
						phase: "settled" as const,
						action: "none" as const,
						reason: `terminal: ${run.status ?? "unknown"}`,
					};
				// 日志只有两种相位，所以必须交叉核对两件"日志表达不了"的事（评审 S2）
				const seen = projected.get(run.runId);
				if (seen?.phase === "awaiting")
					return { runId: run.runId, phase: "awaiting" as const, action: "keep-awaiting" as const, reason: "投影显示仍在等答复" };
				const receipt = runsDir ? readReceiptStatus(runsDir, run.runId) : undefined;
				if (receipt !== undefined) {
					// 回执已落盘 = 其实已终结：settled 那条双写丢了，绝不能判中断让人重派
					return {
						runId: run.runId,
						phase: "settled" as const,
						action: "none" as const,
						reason: `terminal-on-disk: ${receipt} (settled entry missing)`,
					};
				}
				return {
					runId: run.runId,
					phase: "launched" as const,
					action: "settle-interrupted" as const,
					reason: "owner-exited-after-launch",
				};
			});
			// **缺席者**（评审 S1 最危险的一条）：task 投影里有、日志里没有的 run，绝不能从决策里消失——
			// 消失意味着"没人管它"，而它可能真的跑过。给 none 明确堵住重派。
			const known = new Set(journal.runs.map((run) => run.runId));
			for (const run of projection) {
				if (known.has(run.runId)) continue;
				decisions.push({ runId: run.runId, phase: run.phase, action: "none", reason: "journal-missing: 双写可能丢了，需人工确认" });
			}
			return decisions;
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

		// —— B1a 写入面：真实派发在里程碑上追加两条事实（intent / settled） ——
		async recordIntent(input) {
			await appendDispatch({ ...input, kind: "intent" });
		},

		async recordSettled(input) {
			await appendDispatch({ ...input, kind: "settled" });
		},

		async journalRuns() {
			return foldJournal(await readJournalEntries());
		},

		async journalQuestions() {
			return foldQuestions(await readJournalEntries());
		},

		// 两个原子写原语搬去 question-ledger.ts（port 是装配根，不长业务逻辑）；
		// 契约见该模块模块头：批量一次提交、锁内认领、日志不完整一律拒绝。
		...questionLedger,
	};
}

export type { DispatchInput, DispatchResult };
