/**
 * 提问/答复的日志契约（B2「通信改 Submission」的地基）。
 *
 * 为什么不能直接删 `questions.json`：它是**同步**文件存储（`list/current/claim` 都是同步读），
 * 而日志是异步的。一步换成异步会打断提问通道（`alt+a`、`/codex answer`、footer 计数全都读它）。
 * 所以顺序是：先有契约与 fold → 再双写 → 再把读端逐个迁到 fold → 最后删文件。
 *
 * 边界：本模块只定义**事实形状**与折叠规则，不碰磁盘、不发通知。
 * 事实分两类：`asked`（提了什么问题）与 `answered`（谁答的、答案是什么）。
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
			readonly prompt?: string;
			readonly options?: string[];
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

/** 双写钩子：`questions.ts` 在**文件写成功之后**调用，失败不许影响提问通道。 */
export interface QuestionJournalHooks {
	readonly onAsked?: (question: { runId: string; questionId: string; question: string; options?: string[] }) => void;
	readonly onAnswered?: (question: { runId: string; questionId: string }, answer: string) => void;
}

export interface QuestionState {
	readonly questionId: string;
	readonly runId: string;
	readonly askedAt: number;
	readonly prompt?: string;
	readonly options?: string[];
	readonly answeredAt?: number;
	/** 未答时缺省；答了空串也保留（区分"没答"与"答了空"）。 */
	readonly answer?: string | null;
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
	if (data.kind === "asked") return true;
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
				askedAt: previous?.askedAt ?? payload.at,
				prompt: previous?.prompt ?? payload.prompt,
				options: previous?.options ?? payload.options,
				answeredAt: previous?.answeredAt,
				answer: previous?.answer,
			});
			continue;
		}
		// 答复同样"第一次为准"：后到的答复只让已有答案保持原样（与终态不可改写同一口径）
		byId.set(payload.questionId, {
			questionId: payload.questionId,
			runId: previous?.runId ?? payload.runId,
			askedAt: previous?.askedAt ?? payload.at,
			prompt: previous?.prompt,
			options: previous?.options,
			answeredAt: previous?.answeredAt ?? payload.at,
			answer: previous?.answer !== undefined ? previous.answer : payload.answer,
		});
	}
	return { status: "ok", questions: [...byId.values()].sort((a, b) => a.askedAt - b.askedAt) };
}

/**
 * 造下一条提问事实：按该 run 已有链的尾续号。
 * 放在契约模块里是为了让 port 只做"写"，而"号怎么盖、字段怎么填"只有一份实现。
 */
export function nextQuestionPayload(
	input: { runId: string; questionId: string; kind: "asked" | "answered"; prompt?: string; options?: string[]; answer?: string | null },
	last: { seq: number; prevSeq: number | null } | undefined,
	now = Date.now(),
): QuestionPayload {
	const envelope = last ? { seq: last.seq + 1, prevSeq: last.seq } : { seq: 1, prevSeq: null };
	const base = { runId: input.runId, questionId: input.questionId, seq: envelope.seq, prevSeq: envelope.prevSeq, at: now };
	return (
		input.kind === "asked"
			? { ...base, kind: "asked", prompt: input.prompt, options: input.options }
			: { ...base, kind: "answered", answer: input.answer ?? null }
	) as QuestionPayload;
}

/** 还没答的问题（footer 计数、`alt+a` 列表都只要这个）。 */
export function unanswered(questions: readonly QuestionState[]): QuestionState[] {
	return questions.filter((question) => question.answer === undefined);
}
