/**
 * 派发生命周期的日志层（B1a）。
 *
 * 为什么用 entry 而不是新的任务类型：一次真实派发的相位推进由既有编排决定（它知道何时真的起了
 * 进程、何时真拿到回执）。硬塞进上游 task 的相位机就得再实现一套"外部驱动"的等待语义，
 * 那正是评审警告的「两套状态各说各话」。本模块只做两件事：追加事实、fold 回来。
 *
 * 边界：不碰存储路径、不发消息、不起进程；追加与读取由 port 负责（它持有 storage/conversation）。
 *
 * 三条被评审钉过的契约（改之前先读）：
 * 1. **seq 链按 runId 独立**：早期版本把所有条目拼成一条全局链，于是「第二次派发」必然撞 duplicate，
 *    并被 fold 误诊为日志损坏 → 恢复通道整体停摆。现在每个 run 一条链（互不影响），
 *    发号器按 run 续盖（createSeqStamper(resumeAfter)）。
 * 2. **终态写一次就不再变**：settled 的类型里 status 是**必填**（把洞从运行时搬到编译期）；
 *    后到的 settled 只增加 settlings 计数，结论不同则写 anomaly，绝不改写 status/reason。
 * 3. **两种失败必须可区分**：`log-incomplete`（自家条目坏了/链断了）与"空日志"（合法的没有记录）
 *    用可辨识联合表示，调用方必须 narrow —— 少看一眼就会把"没派过"当成"日志坏了"（或反之）。
 */
import { defineEntry } from "./entry.js";
import { checkSeqChain, type SeqEnvelope } from "./seq.js";

export type SettledSteeringEntry = { readonly turn: number; readonly status: "applied" | "dropped"; readonly reason?: string };

export type DispatchPayload =
	| {
			readonly runId: string;
			readonly kind: "intent";
			readonly seq: number;
			readonly prevSeq: number | null;
			readonly at: number;
			readonly agent?: string;
			readonly briefRef?: string;
			readonly pid?: number;
			readonly attemptId?: string;
	  }
	| {
			readonly runId: string;
			readonly kind: "settled";
			readonly seq: number;
			readonly prevSeq: number | null;
			readonly at: number;
			/** 与 receipt 的终态词表一致；**必填**——没有结论的 settled 是无意义的 */
			readonly status: string;
			readonly reason?: string;
			readonly receiptRef?: string;
			/** 以下字段是为"删掉派生文件后仍能重建视图"而记（评审 F2：JournalRun 装不下就等于数值会变）。 */
			readonly agent?: string;
			/** 展示名与任务首行：/codex runs、看板、job 汇总都要它们（删 meta 后只能靠日志）。 */
			readonly name?: string;
			readonly task?: string;
			readonly model?: string;
			readonly modelResolved?: string;
			readonly effortResolved?: string;
			readonly agentVersion?: string;
			readonly durationMs?: number;
			/** 删掉 meta.json 后视图重建所需（B3 收口）：缺什么就空着，不许编造。 */
			readonly turns?: number;
			readonly steering?: SettledSteeringEntry[];
			readonly profile?: string;
			readonly jobId?: string;
			readonly cwd?: string;
			readonly startedAt?: number;
			readonly threadId?: string;
			readonly worktree?: string;
			/** 只记 status：metrics 判 blocked 只要它，整份报告会让每条日志膨胀一个量级。 */
			readonly structured?: { readonly status?: string };
			readonly patch?: string;
			readonly verify?: string;
			readonly planOnly?: boolean;
			/** 提问修订号：`ui/questions.ts` 用它判断"这条提问是否已被新提问取代"。 */
			readonly questionRevision?: number;
			/** 该 run 用的 agent 配置目录（`/codex log` 要指向 qoder 原生会话文件）。 */
			readonly configDir?: string;
			/**
			 * 派发所在的机器名。
			 *
			 * 为什么记：判活要用 pid，而 **PID 会跨机复用**——A 机的死 run 拿到 B 机看，
			 * 恰好撞上同号进程就会被判"还活着"，永远不给清理。多机共用 `~/.pi/agent` 时尤其危险。
			 */
			readonly hostname?: string;
	  };

export const DispatchEntry = defineEntry<DispatchPayload>("orchestration.dispatch");

export interface JournalRun {
	readonly runId: string;
	readonly phase: "launched" | "settled";
	readonly agent?: string;
	readonly briefRef?: string;
	readonly status?: string;
	readonly reason?: string;
	readonly receiptRef?: string;
	readonly agentResolved?: string;
	readonly name?: string;
	readonly task?: string;
	readonly modelResolved?: string;
	readonly effortResolved?: string;
	readonly agentVersion?: string;
	readonly durationMs?: number;
	readonly questionRevision?: number;
	readonly configDir?: string;
	readonly hostname?: string;
	readonly turns?: number;
	readonly steering?: SettledSteeringEntry[];
	readonly profile?: string;
	readonly jobId?: string;
	readonly cwd?: string;
	readonly startedAt?: number;
	readonly threadId?: string;
	readonly worktree?: string;
	readonly structured?: { readonly status?: string };
	readonly patch?: string;
	readonly verify?: string;
	readonly planOnly?: boolean;
	readonly intents: number;
	readonly settlings: number;
	/**
	 * intent 里登记的**子 CLI pid**（`port.ts` 的 payload.pid）。
	 *
	 * 为什么必须留在 fold 结果里：判活要回答"Pi 被 kill -9 后子进程还在不在"，
	 * 而这个 pid 只在 intent 事实里；以前折叠时被丢弃，于是那条判据根本无法实现。
	 * 只保留最后一个：孩子是当前尝试的，历史 pid 已无意义（且会指向被复用的号）。
	 */
	readonly launchedPid?: number;
	/** 该 run 最近一条事实的时间。用来判断"某个缺口是不是早于日志真正开始记录之后"。 */
	readonly lastAt: number;
	/** 后到的 settled 与第一条结论不同：留痕但**不改写**终态。 */
	readonly anomaly?: string;
}

export type FoldResult =
	{ readonly status: "ok"; readonly runs: readonly JournalRun[] } | { readonly status: "log-incomplete"; readonly reason: string };

/** 入参保留 `kind`：才能区分"别人的条目（忽略）"与"自家条目但 data 坏（必须报损坏）"。 */
export interface JournalEntry {
	readonly kind?: unknown;
	readonly data?: unknown;
}

const KIND = DispatchEntry.kind;

function isPayload(value: unknown): value is DispatchPayload {
	if (value === null || typeof value !== "object") return false;
	const data = value as Record<string, unknown>;
	if (typeof data.runId !== "string" || data.runId.length === 0) return false;
	if (typeof data.seq !== "number" || !Number.isInteger(data.seq) || data.seq < 1) return false;
	if (data.prevSeq !== null && (typeof data.prevSeq !== "number" || !Number.isInteger(data.prevSeq))) return false;
	if (data.kind === "intent") return true;
	return data.kind === "settled" && typeof data.status === "string" && data.status.length > 0;
}

/**
 * 把条目折成每个 run 的当前状态。
 *
 * 校验顺序：先按 kind 认出自家条目 → 形状坏即 log-incomplete（不静默丢）→ 再按 runId 分组，
 * 每组独立做 seq 链校验（F1）→ 最后逐组合并状态。
 */
/**
 * 部分折叠：**好的 run 照常返回，坏的只报 id**。
 *
 * 为什么需要（评审 F8）：现在是"任一 run 链坏 → 整体 log-incomplete"，
 * 调用方一看不是 ok 就整体放弃——于是一条坏链能让 /codex runs 与恢复**全部**看不见历史，
 * 用户看到的是"任务消失了"。但单条链坏与其它 run 无关（这正是每组独立校验的理由）。
 *
 * 形状坏的条目仍整体失败：那种情况下连"这条属于哪个 run"都不知道，无法只跳一个。
 */
export function foldJournalPartial(entries: readonly JournalEntry[]): {
	runs: JournalRun[];
	brokenRunIds: string[];
} {
	const ours: DispatchPayload[] = [];
	for (const entry of entries) {
		if (entry.kind !== KIND) continue;
		if (!isPayload(entry.data)) continue; // 形状坏到认不出 run：既不能归组也不该拖垮全体
		ours.push(entry.data);
	}
	const chains = new Map<string, DispatchPayload[]>();
	for (const payload of ours) {
		const chain = chains.get(payload.runId);
		if (chain) chain.push(payload);
		else chains.set(payload.runId, [payload]);
	}
	const runs: JournalRun[] = [];
	const brokenRunIds: string[] = [];
	for (const [runId, chain] of chains) {
		const checked = checkSeqChain(chain.map((p): SeqEnvelope => ({ seq: p.seq, prevSeq: p.prevSeq })));
		if (checked.status !== "ok") {
			brokenRunIds.push(runId);
			continue;
		}
		let current: JournalRun | undefined;
		for (const payload of chain) current = applyPayload(runId, current, payload);
		if (current) runs.push(current);
	}
	return { runs, brokenRunIds };
}

export function foldJournal(entries: readonly JournalEntry[]): FoldResult {
	const ours: DispatchPayload[] = [];
	for (const entry of entries) {
		if (entry.kind !== KIND) continue; // 别人的条目：忽略（同一会话里还有别的 entry）
		if (!isPayload(entry.data)) {
			// 自家条目但形状坏：不能当成"没有记录"——那会让恢复方以为无事可做
			return { status: "log-incomplete", reason: `malformed dispatch entry: ${JSON.stringify(entry.data)?.slice(0, 200)}` };
		}
		ours.push(entry.data);
	}

	const chains = new Map<string, DispatchPayload[]>();
	for (const payload of ours) {
		const chain = chains.get(payload.runId);
		if (chain) chain.push(payload);
		else chains.set(payload.runId, [payload]);
	}
	for (const [runId, chain] of chains) {
		const result = checkSeqChain(chain.map((p): SeqEnvelope => ({ seq: p.seq, prevSeq: p.prevSeq })));
		if (result.status !== "ok") {
			// 每个 run 一条链：一个 run 坏了不该毒化其它 run，但必须报出是哪一个
			return {
				status: "log-incomplete",
				reason: `${runId}: ${result.failure.reason} at #${result.failure.at} — ${result.failure.detail}`,
			};
		}
	}

	const runs: JournalRun[] = [];
	for (const [runId, chain] of chains) {
		let current: JournalRun | undefined;
		for (const payload of chain) {
			current = applyPayload(runId, current, payload);
		}
		if (current) runs.push(current);
	}
	return { status: "ok", runs };
}

/** 单条事实的状态转移。终态之后的任何事实都只做"留痕"，不改结论。 */
function applyPayload(runId: string, previous: JournalRun | undefined, payload: DispatchPayload): JournalRun {
	if (payload.kind === "intent") {
		return {
			runId,
			phase: previous?.phase === "settled" ? "settled" : "launched",
			agent: previous?.agent ?? payload.agent,
			briefRef: previous?.briefRef ?? payload.briefRef,
			status: previous?.status,
			reason: previous?.reason,
			receiptRef: previous?.receiptRef,
			intents: (previous?.intents ?? 0) + 1,
			settlings: previous?.settlings ?? 0,
			launchedPid: typeof payload.pid === "number" ? payload.pid : previous?.launchedPid,
			lastAt: payload.at,
			anomaly: previous?.anomaly,
		};
	}
	const settledAlready = previous?.phase === "settled";
	const conflict = settledAlready && previous?.status !== payload.status;
	return {
		runId,
		phase: "settled",
		// agent 不能只从 intent 继承：**归档只保留 settled 事实**，intent 被丢掉后
		// 这个字段就会变 undefined，于是 /codex runs 显示 unknown、qoder 的 credits 缺失也统计不到
		// （对账用例抓出来的：只有 settled 的 run，missingCredits 少算 1）。
		agent: settledAlready ? previous?.agent : (previous?.agent ?? payload.agent),
		briefRef: previous?.briefRef,
		// 第一条结论优先：settledAlready 时绝不覆盖 status/reason/receiptRef
		status: settledAlready ? previous?.status : payload.status,
		reason: settledAlready ? previous?.reason : payload.reason,
		receiptRef: settledAlready ? previous?.receiptRef : payload.receiptRef,
		// 终态之后不再改写这些"实际用了什么"的事实（与 status 同一口径）
		agentResolved: settledAlready ? previous?.agentResolved : payload.agent,
		name: settledAlready ? previous?.name : payload.name,
		task: settledAlready ? previous?.task : payload.task,
		modelResolved: settledAlready ? previous?.modelResolved : payload.modelResolved,
		effortResolved: settledAlready ? previous?.effortResolved : payload.effortResolved,
		agentVersion: settledAlready ? previous?.agentVersion : payload.agentVersion,
		durationMs: settledAlready ? previous?.durationMs : payload.durationMs,
		questionRevision: settledAlready ? previous?.questionRevision : payload.questionRevision,
		hostname: settledAlready ? previous?.hostname : payload.hostname,
		configDir: settledAlready ? previous?.configDir : payload.configDir,
		// 终态事实同口径：第一条 settled 记下什么就是什么（后续 settled 只留痕，见模块头契约 2）
		turns: settledAlready ? previous?.turns : payload.turns,
		steering: settledAlready ? previous?.steering : payload.steering,
		profile: settledAlready ? previous?.profile : payload.profile,
		jobId: settledAlready ? previous?.jobId : payload.jobId,
		cwd: settledAlready ? previous?.cwd : payload.cwd,
		startedAt: settledAlready ? previous?.startedAt : payload.startedAt,
		threadId: settledAlready ? previous?.threadId : payload.threadId,
		worktree: settledAlready ? previous?.worktree : payload.worktree,
		structured: settledAlready ? previous?.structured : payload.structured,
		patch: settledAlready ? previous?.patch : payload.patch,
		verify: settledAlready ? previous?.verify : payload.verify,
		planOnly: settledAlready ? previous?.planOnly : payload.planOnly,
		intents: previous?.intents ?? 0,
		settlings: (previous?.settlings ?? 0) + 1,
		launchedPid: previous?.launchedPid,
		lastAt: payload.at,
		anomaly: conflict ? `later settled as ${payload.status}, ignored` : previous?.anomaly,
	};
}
