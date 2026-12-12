/**
 * 提问/答复的日志契约（B2「通信改 Submission」的地基）。
 *
 * 日志是唯一持久化真源；UI 的同步读端只读 hydration 后的内存缓存。
 * 写端必须先提交事实再改缓存，答复认领还必须在端口锁内完成 check-and-append。
 *
 * 边界：本模块只定义**事实形状**与折叠规则，不碰磁盘、不发通知。
 * `asked` / `answered` / `cancelled` / `notified` 共用一条 run 级 seq 链。
 * 与 dispatch 分开一个 kind：提问不是"派发"，混进同一条 seq 链会让派发 fold 读到别人的条目。
 */
import { defineEntry } from "@earendil-works/pi-durable";
import { checkSeqChain, type SeqEnvelope } from "./seq.js";

export type QuestionPayload =
	| {
			readonly runId: string;
			readonly questionId: string;
			readonly kind: "asked";
			readonly seq: number;
			readonly prevSeq: number | null;
			readonly at: number;
			/**
			 * 原提问时刻（回填时用）：日志自己的 `at` 是**写入**时刻，拿它当 askedAt 会让
			 * 补进来的老问题排到最新（实测：真实数据上两条待答顺序整个反过来）。
			 */
			readonly askedAt?: number;
			readonly prompt?: string;
			readonly options?: string[];
			/** 以下都是 questions.json 读端真正用到的字段，缺一个迁移后行为就会变（评审 Q4）。 */
			readonly expiresAt?: number;
			readonly revision?: number;
			readonly threadId?: string;
			readonly resumeSpec?: { task?: string; cwd?: string; worktree?: string | boolean };
			readonly agent?: string;
			readonly context?: string;
			readonly nextStep?: string;
			readonly owner?: string;
			/** 原提问所在工作区：答复必须回到这里，不能只靠 resumeSpec.worktree 的布尔值。 */
			readonly worktree?: string;
			readonly decisionKind?: string;
			readonly discussionDir?: string;
	  }
	| {
			readonly runId: string;
			readonly questionId: string;
			readonly kind: "cancelled";
			readonly seq: number;
			readonly prevSeq: number | null;
			readonly at: number;
			readonly reason?: string;
	  }
	| {
			readonly runId: string;
			readonly questionId: string;
			readonly kind: "notified";
			readonly seq: number;
			readonly prevSeq: number | null;
			readonly at: number;
	  }
	| {
			readonly runId: string;
			readonly questionId: string;
			readonly kind: "answered";
			readonly seq: number;
			readonly prevSeq: number | null;
			readonly at: number;
			/** 答复正文；`null` 表示"空答复/取消"，与"没答"必须区分。 */
			readonly answer: string | null;
	  };

export const QuestionEntry = defineEntry<QuestionPayload>("orchestration.question");

/**
 * 提问对象 → 双写事实的字段映射（只有一个地方定义，避免两边漂移）。
 * 用结构化参数而不是 `Question` 类型：契约模块不反向依赖 UI 层。
 *
 * 输入键沿用 `Question` 的 `question`（正文），**输出键叫 `prompt`**（与 QuestionFacts 同名）。
 * 写入端可以直接 `{ ...toAskedFacts(q), kind: "asked" }`，不必手抄字段；
 * 手抄曾漏掉 worktree 与 decisionKind/discussionDir，导致待裁决恢复后消失。
 */
export function toAskedFacts(question: {
	runId: string;
	questionId: string;
	question: string;
	options?: string[];
	expiresAt?: number;
	revision?: number;
	threadId?: string;
	resumeSpec?: { task?: string; cwd?: string; worktree?: string | boolean };
	agent?: string;
	context?: string;
	nextStep?: string;
	owner?: string;
	worktree?: string;
	/** 讨论待裁决为 "decision"；读端靠它决定要不要查 discussionDir 而不是 run meta。 */
	kind?: "agent" | "decision";
	discussionDir?: string;
}) {
	return {
		runId: question.runId,
		questionId: question.questionId,
		prompt: question.question,
		options: question.options,
		expiresAt: question.expiresAt,
		revision: question.revision,
		threadId: question.threadId,
		resumeSpec: question.resumeSpec,
		agent: question.agent,
		context: question.context,
		nextStep: question.nextStep,
		owner: question.owner,
		worktree: question.worktree,
		decisionKind: question.kind === "decision" ? "decision" : undefined,
		discussionDir: question.discussionDir,
	};
}

export interface QuestionState {
	readonly questionId: string;
	readonly runId: string;
	readonly askedAt: number;
	readonly prompt?: string;
	readonly options?: string[];
	/** open / answered / cancelled —— 取消的问题必须能被识别，否则迁移后会"复活"继续催。 */
	readonly state: "open" | "answered" | "cancelled";
	readonly expiresAt?: number;
	readonly revision?: number;
	readonly threadId?: string;
	readonly resumeSpec?: { task?: string; cwd?: string; worktree?: string | boolean };
	readonly agent?: string;
	readonly context?: string;
	readonly nextStep?: string;
	readonly owner?: string;
	readonly worktree?: string;
	readonly decisionKind?: string;
	readonly discussionDir?: string;
	readonly answeredAt?: number;
	/** 未答时缺省；答了空串也保留（区分"没答"与"答了空"）。 */
	readonly answer?: string | null;
	readonly cancelledAt?: number;
	readonly cancelReason?: string;
	readonly notifiedAt?: number;
}

export type QuestionFold =
	| { readonly status: "ok"; readonly questions: readonly QuestionState[] }
	| { readonly status: "log-incomplete"; readonly reason: string };

const KIND = QuestionEntry.kind;

function isValid(value: unknown): value is QuestionPayload {
	if (value === null || typeof value !== "object") return false;
	const data = value as Record<string, unknown>;
	if (typeof data.runId !== "string" || data.runId.length === 0) return false;
	if (typeof data.questionId !== "string" || data.questionId.length === 0) return false;
	if (typeof data.seq !== "number" || !Number.isInteger(data.seq) || data.seq < 1) return false;
	if (data.prevSeq !== null && (typeof data.prevSeq !== "number" || !Number.isInteger(data.prevSeq))) return false;
	if (data.kind === "asked" || data.kind === "cancelled" || data.kind === "notified") return true;
	return data.kind === "answered" && (data.answer === null || typeof data.answer === "string");
}

/** 按 runId 分链校验（与 dispatch 同一口径）：一个 run 的链坏了不毒化别的 run。 */
export function foldQuestions(entries: readonly { readonly kind?: unknown; readonly data?: unknown }[]): QuestionFold {
	const ours: QuestionPayload[] = [];
	for (const entry of entries) {
		if (entry.kind !== KIND) continue;
		if (!isValid(entry.data))
			return { status: "log-incomplete", reason: `malformed question entry: ${JSON.stringify(entry.data)?.slice(0, 160)}` };
		ours.push(entry.data);
	}
	const chains = new Map<string, QuestionPayload[]>();
	for (const payload of ours) {
		const chain = chains.get(payload.runId);
		if (chain) chain.push(payload);
		else chains.set(payload.runId, [payload]);
	}
	for (const [runId, chain] of chains) {
		const result = checkSeqChain(chain.map((p): SeqEnvelope => ({ seq: p.seq, prevSeq: p.prevSeq })));
		if (result.status !== "ok")
			return { status: "log-incomplete", reason: `${runId}: ${result.failure.reason} at #${result.failure.at}` };
	}
	const byId = new Map<string, QuestionState>();
	for (const payload of ours) {
		const previous = byId.get(payload.questionId);
		if (payload.kind === "asked") {
			byId.set(payload.questionId, {
				questionId: payload.questionId,
				runId: payload.runId,
				askedAt: previous?.askedAt ?? payload.askedAt ?? payload.at,
				prompt: previous?.prompt ?? payload.prompt,
				options: previous?.options ?? payload.options,
				state: previous?.state ?? "open",
				expiresAt: previous?.expiresAt ?? payload.expiresAt,
				revision: previous?.revision ?? payload.revision,
				threadId: previous?.threadId ?? payload.threadId,
				resumeSpec: previous?.resumeSpec ?? payload.resumeSpec,
				agent: previous?.agent ?? payload.agent,
				context: previous?.context ?? payload.context,
				nextStep: previous?.nextStep ?? payload.nextStep,
				owner: previous?.owner ?? payload.owner,
				worktree: previous?.worktree ?? payload.worktree,
				decisionKind: previous?.decisionKind ?? payload.decisionKind,
				discussionDir: previous?.discussionDir ?? payload.discussionDir,
				answeredAt: previous?.answeredAt,
				answer: previous?.answer,
				cancelledAt: previous?.cancelledAt,
				cancelReason: previous?.cancelReason,
				notifiedAt: previous?.notifiedAt,
			});
			continue;
		}
		// 已取消的问题不再接受答复（取消是终态），答复也只认第一次
		if (payload.kind === "cancelled") {
			byId.set(payload.questionId, {
				...((previous ?? {
					questionId: payload.questionId,
					runId: payload.runId,
					askedAt: payload.at,
					state: "open",
				}) as QuestionState),
				state: previous?.state === "answered" ? "answered" : "cancelled",
				cancelledAt: previous?.cancelledAt ?? payload.at,
				cancelReason: previous?.cancelReason ?? payload.reason,
			});
			continue;
		}
		if (payload.kind === "notified") {
			if (previous) byId.set(payload.questionId, { ...previous, notifiedAt: previous.notifiedAt ?? payload.at });
			continue;
		}
		byId.set(payload.questionId, {
			questionId: payload.questionId,
			runId: previous?.runId ?? payload.runId,
			askedAt: previous?.askedAt ?? payload.at,
			prompt: previous?.prompt,
			options: previous?.options,
			state: previous?.state === "cancelled" ? "cancelled" : "answered",
			expiresAt: previous?.expiresAt,
			revision: previous?.revision,
			threadId: previous?.threadId,
			resumeSpec: previous?.resumeSpec,
			agent: previous?.agent,
			context: previous?.context,
			nextStep: previous?.nextStep,
			owner: previous?.owner,
			worktree: previous?.worktree,
			decisionKind: previous?.decisionKind,
			discussionDir: previous?.discussionDir,
			answeredAt: previous?.answeredAt ?? payload.at,
			answer: previous?.answer !== undefined ? previous.answer : payload.answer,
			notifiedAt: previous?.notifiedAt,
		});
	}
	return { status: "ok", questions: [...byId.values()].sort((a, b) => a.askedAt - b.askedAt) };
}

/** 提问/答复的写入事实（port 的写入口参数；放在契约模块里，避免 port 越行数上限）。 */
export interface QuestionFacts {
	readonly runId: string;
	readonly questionId: string;
	readonly kind: "asked" | "answered" | "cancelled" | "notified";
	/** 原提问时刻（只有回填需要传；正常提问用写入时刻即可）。 */
	readonly askedAt?: number;
	readonly prompt?: string;
	readonly options?: string[];
	readonly answer?: string | null;
	readonly reason?: string;
	readonly expiresAt?: number;
	readonly revision?: number;
	readonly threadId?: string;
	readonly resumeSpec?: { task?: string; cwd?: string; worktree?: string | boolean };
	readonly agent?: string;
	readonly context?: string;
	readonly nextStep?: string;
	readonly owner?: string;
	readonly worktree?: string;
	readonly decisionKind?: string;
	readonly discussionDir?: string;
}

/**
 * 造下一条提问事实：按该 run 已有链的尾续号。
 * 放在契约模块里是为了让 port 只做"写"，而"号怎么盖、字段怎么填"只有一份实现。
 */
export function nextQuestionPayload(
	input: {
		runId: string;
		questionId: string;
		kind: "asked" | "answered" | "cancelled" | "notified";
		askedAt?: number;
		prompt?: string;
		options?: string[];
		answer?: string | null;
		reason?: string;
		expiresAt?: number;
		revision?: number;
		threadId?: string;
		resumeSpec?: { task?: string; cwd?: string; worktree?: string | boolean };
		agent?: string;
		context?: string;
		nextStep?: string;
		owner?: string;
		worktree?: string;
		decisionKind?: string;
		discussionDir?: string;
	},
	last: { seq: number; prevSeq: number | null } | undefined,
	now = Date.now(),
): QuestionPayload {
	const envelope = last ? { seq: last.seq + 1, prevSeq: last.seq } : { seq: 1, prevSeq: null };
	const base = { runId: input.runId, questionId: input.questionId, seq: envelope.seq, prevSeq: envelope.prevSeq, at: now };
	if (input.kind === "answered") return { ...base, kind: "answered", answer: input.answer ?? null };
	if (input.kind === "notified") return { ...base, kind: "notified" };
	if (input.kind === "cancelled") return { ...base, kind: "cancelled", reason: input.reason };
	const { kind: _kind, answer: _answer, reason: _reason, ...rest } = input;
	return { ...base, ...rest, kind: "asked" } as QuestionPayload;
}

/** 还没答的问题（footer 计数、`alt+a` 列表都只要这个）。 */
export function unanswered(questions: readonly QuestionState[]): QuestionState[] {
	// 取消的问题不算待答（否则迁移后会一直催一个用户已经放弃的问题）
	return questions.filter((question) => question.state === "open");
}

/**
 * 日志事实 → 提问对象的字段映射。
 *
 * 为什么放在这里而不是 ui/questions.ts：这是**日志那种数据结构**的解读方式，
 * 与"界面怎么用"无关；放在 journal 侧可以让 UI 侧只剩行为，也可以在别处（回执/看板）复用。
 * 缺省值不是随手写：`expiresAt` 缺失时按 KEEP_DAYS 推（老事实没有这个字段），
 * `threadId` 缺失给空串而不是 undefined（调用方一致按字符串比较）。
 */
export function journalStateToQuestionFields(state: QuestionState, keepDays: number) {
	return {
		questionId: state.questionId,
		runId: state.runId,
		threadId: state.threadId ?? "",
		agent: state.agent ?? "codex",
		question: state.prompt ?? "",
		context: state.context ?? "",
		nextStep: state.nextStep ?? "",
		createdAt: state.askedAt,
		expiresAt: state.expiresAt ?? state.askedAt + keepDays * 86400_000,
		revision: state.revision ?? 1,
		state: state.state,
		kind: state.decisionKind === "decision" ? ("decision" as const) : ("agent" as const),
		owner: state.owner,
		options: state.options ? [...state.options] : undefined,
		discussionDir: state.discussionDir,
		cancelledAt: state.cancelledAt,
		notifiedAt: state.notifiedAt,
		answer: state.answer ?? undefined,
		answeredAt: state.answeredAt,
		resumeSpec: state.resumeSpec ?? { task: "继续原任务" },
		worktree: state.worktree,
	};
}
