/** Test-only in-memory journal with the same batch and claim semantics as OrchestrationPort. */
import { foldQuestions, nextQuestionPayload, type QuestionPayload } from "../../extensions/multi-agent/orchestration/question-journal.js";
import type { QuestionDependencies } from "../../extensions/multi-agent/ui/questions.js";

export function createMemoryQuestionJournal() {
	const entries: { kind: string; data: QuestionPayload }[] = [];
	const append = (input: Parameters<typeof nextQuestionPayload>[0]) => {
		const last = entries.filter((entry) => entry.data.runId === input.runId).at(-1)?.data;
		const data = nextQuestionPayload(input, last);
		entries.push({ kind: "orchestration.question", data });
	};
	const deps: QuestionDependencies = {
		async ensure() {},
		async write(facts) {
			for (const fact of facts) append(fact);
		},
		async claim(runId, questionId, answer) {
			//  async 函数在首个 await 前同步执行；这里故意不 await，模拟端口锁内的原子 check-and-append。
			const folded = foldQuestions(entries);
			if (folded.status !== "ok") throw new Error(folded.reason);
			if (folded.questions.find((question) => question.questionId === questionId)?.state !== "open") return { claimed: false };
			append({ runId, questionId, kind: "answered", answer });
			return { claimed: true };
		},
		async hydrate() {
			const folded = foldQuestions(entries);
			if (folded.status !== "ok") throw new Error(folded.reason);
			return folded.questions;
		},
	};
	return { entries, deps };
}
