/**
 * 把异步 hydrate 结果缓存成同步读端可取的提问快照。
 *
 * 为什么需要这层：footer 与答复选择器不能改成 async，但日志读取必须是 async。
 * 本模块只负责刷新、字段映射与纪元校验；对账判据仍由 question-hydrate 决定，
 * 文件仍是任何不确定情况下的唯一回退源。对 port 只保留类型依赖，避免开关关闭时加载 pi-durable。
 */
import { KEEP_DAYS } from "../core/config.js";
import type { Question } from "../ui/questions.js";
import { hydrateQuestions, questionsFileEpoch, type HydrateResult } from "./question-hydrate.js";
import type { QuestionState } from "./question-journal.js";
import type { OrchestrationPort } from "./port.js";

export interface Snapshot extends HydrateResult {
	/** 已映射成 UI 形状的全部提问；只有 source=journal 且纪元未变才允许被同步读取。 */
	readonly questions: readonly Question[];
}

function toQuestion(state: QuestionState): Question {
	const resumeWorktree = state.resumeSpec?.worktree;
	return {
		questionId: state.questionId,
		runId: state.runId,
		threadId: state.threadId ?? "",
		agent: state.agent === "qoder" ? "qoder" : "codex",
		question: state.prompt ?? "",
		context: state.context ?? "",
		nextStep: state.nextStep ?? "",
		createdAt: state.askedAt,
		// 旧日志没有过期时间；补默认值而不是给 0，否则 open() 会把这些待答全部过滤掉。
		expiresAt: state.expiresAt ?? state.askedAt + KEEP_DAYS * 86400_000,
		revision: state.revision ?? 0,
		state: state.state,
		kind: state.decisionKind ? "decision" : undefined,
		owner: state.owner === "pi" || state.owner === "user" ? state.owner : undefined,
		options: state.options ? [...state.options] : undefined,
		discussionDir: state.discussionDir,
		cancelledAt: state.cancelledAt,
		answer: state.answer ?? undefined,
		answeredAt: state.answeredAt,
		resumeSpec: {
			...state.resumeSpec,
			task: state.resumeSpec?.task ?? "继续原任务",
			// TaskSpec 的 worktree 是布尔开关；原工作区路径由 Question.worktree 单独承载。
			worktree: typeof resumeWorktree === "boolean" ? resumeWorktree : undefined,
		},
		worktree: state.worktree,
	};
}

export function createQuestionSnapshot(options: { port(): Pick<OrchestrationPort, "journalQuestions"> | undefined; runsDir: string }) {
	let current: Snapshot | undefined;
	let inFlight: Promise<void> | undefined;
	const refresh = (): Promise<void> => {
		if (inFlight) return inFlight;
		inFlight = (async () => {
			try {
				const port = options.port();
				if (!port) {
					current = undefined;
					return;
				}
				const hydrated = await hydrateQuestions(port, options.runsDir);
				current = { ...hydrated, questions: hydrated.journal.map(toQuestion) };
			} catch (error) {
				// 快照失败也必须留警告；questions 仅供观测，source=file 保证它不会成为读端。
				current = {
					source: "file",
					journal: [],
					file: [],
					questions: [],
					warnings: [`刷新提问快照失败：${error instanceof Error ? error.message : String(error)}`],
					epoch: questionsFileEpoch(options.runsDir),
				};
			}
		})().finally(() => {
			inFlight = undefined;
		});
		return inFlight;
	};
	const take = (): readonly Question[] | undefined => {
		try {
			const snapshot = current;
			if (!snapshot || !options.port() || snapshot.source !== "journal" || snapshot.epoch !== questionsFileEpoch(options.runsDir)) {
				// 不猜：拿不到可信日志就用文件源，本轮在后台重试一次。
				// “日志里真的一条提问也没有”是合法结论（epoch 与对账都已确认过），不能拿它当失败——
				// 否则开关永远只在“恰好有待答”时生效，无法验证也无法解释。
				void refresh();
				return undefined;
			}
			return snapshot.questions;
		} catch {
			void refresh();
			return undefined;
		}
	};
	return { refresh, take, state: () => current };
}
