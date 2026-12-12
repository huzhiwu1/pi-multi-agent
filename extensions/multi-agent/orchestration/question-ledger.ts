/**
 * 提问账本的两个**原子写原语**：批量追加事实、认领答复。
 *
 * 为什么单独成模块：这两件事的契约是"锁内一次提交"，与 port 的其余装配（打开 harness、
 * 各种 fold、dispatch）不是同一层关注点。留在 port.ts 里它会继续超 450 行上限，
 * 而 port 是装配根，不该长业务逻辑。
 *
 * 契约（三条，改动前先读）：
 *  1. `recordQuestions` 一次提交整批事实——"取消旧题 + 新增问题"必须同生共死，
 *     否则崩在中间会留下"旧题已取消、新题没出现"的半状态（用户表现为提问凭空消失）。
 *  2. `claimQuestionAnswer` 必须**锁内**判 `state === "open"` 再追加 answered：
 *     两个 Pi 会话可能同时答复同一问题，谁先提交谁赢，输的一方拿到 `claimed:false`。
 *  3. 日志不完整（`log-incomplete`）时一律**拒绝写入**，不猜、不补、不回退到文件。
 *
 * 类型边界：本模块不 import harness。port.ts 提供三个纯数据动作（读账本、折叠、提交），
 * 所有 harness 类型都留在 port 里——这样这里只依赖 `QuestionPayload` 这一种数据结构。
 */
import type { QuestionFacts, QuestionPayload } from "./question-journal.js";
import { nextQuestionPayload } from "./question-journal.js";

export interface QuestionLedgerDeps {
	/** 串行化日志追加的互斥锁。 */
	withAppendLock<T>(work: () => Promise<T>): Promise<T>;
	/** 读并折叠账本：一次读、返回折叠结果与每个 run 的最后一条 payload（续链要用）。 */
	readLedger(): Promise<{
		status: string;
		reason?: string;
		questions: readonly { runId: string; questionId: string; state: string }[];
		payloads: readonly QuestionPayload[];
	}>;
	/** 整批一次提交；实现方负责拿可写句柄与 commit，失败要抛出（不得吞）。 */
	appendFacts(payloads: readonly QuestionPayload[]): Promise<void>;
}

export function createQuestionLedger(deps: QuestionLedgerDeps) {
	function requireComplete(status: string, reason?: string): void {
		if (status !== "ok") throw new Error(`refused: log-incomplete (${reason})`);
	}

	return {
		async recordQuestions(inputs: readonly QuestionFacts[]): Promise<void> {
			if (inputs.length === 0) return;
			await deps.withAppendLock(async () => {
				const ledger = await deps.readLedger();
				requireComplete(ledger.status, ledger.reason);
				// 同一批里每个 run 各自续链；只读一次账本、只提交一次，
				// 这样“新题已存、旧题取消丢失”在物理上不可能发生。
				const tails = new Map<string, QuestionPayload>();
				for (const payload of ledger.payloads) tails.set(payload.runId, payload);
				const payloads = inputs.map((input) => {
					const payload = nextQuestionPayload(input, tails.get(input.runId));
					tails.set(input.runId, payload);
					return payload;
				});
				await deps.appendFacts(payloads);
			});
		},

		async claimQuestionAnswer(runId: string, questionId: string, answer: string): Promise<{ readonly claimed: boolean }> {
			return deps.withAppendLock(async () => {
				const ledger = await deps.readLedger();
				requireComplete(ledger.status, ledger.reason);
				const question = ledger.questions.find((item) => item.runId === runId && item.questionId === questionId);
				if (question?.state !== "open") return { claimed: false };
				const last = ledger.payloads.filter((payload) => payload.runId === runId).at(-1);
				await deps.appendFacts([nextQuestionPayload({ runId, questionId, kind: "answered", answer }, last)]);
				return { claimed: true };
			});
		},
	};
}
