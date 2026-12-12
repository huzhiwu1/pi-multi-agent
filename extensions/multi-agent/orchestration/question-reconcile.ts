/**
 * 文件 ↔ 日志的提问对账与回填（迁读端前最后一块前置）。
 *
 * 为什么必须有：双写是"先写文件、后记日志"。崩溃/超时/端口不可写都会在这两步之间留缺口：
 * 文件里有这条问题，日志里没有。此时若直接迁读端，那些待答会**凭空消失**（用户的问题被吞）。
 *
 * 边界：
 * - 只读对账（reconcileQuestions）与显式回填（backfillQuestions）分开，回填默认不写；
 * - 只回填**文件里有、日志里没有**的事实，绝不修改日志已有结论（与"终态不可改写"一致）；
 * - 取消/已答的事实也回填——否则迁移后已取消的问题会复活。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { OrchestrationPort } from "./port.js";
import type { QuestionFold } from "./question-journal.js";

/** questions.json 里我们真正需要的最小形状（不依赖 UI 类型，避免反向依赖）。 */
export interface FileQuestion {
	readonly questionId: string;
	readonly runId: string;
	readonly question: string;
	readonly options?: string[];
	readonly state: string;
	readonly answer?: string;
	readonly expiresAt?: number;
	readonly revision?: number;
	readonly threadId?: string;
	readonly resumeSpec?: { task?: string; cwd?: string; worktree?: string | boolean };
	readonly agent?: string;
	readonly context?: string;
	readonly nextStep?: string;
	readonly owner?: string;
	readonly createdAt?: number;
}

export interface QuestionReconcile {
	/** 文件里有、日志里没有：迁移后这些待答会消失，必须先回填。 */
	readonly missing: readonly FileQuestion[];
	/** 两边都有但状态不同：回填不会覆盖（终态不可改写），只报给人看。 */
	readonly mismatched: readonly { readonly questionId: string; readonly file: string; readonly journal: string }[];
	readonly checked: number;
}

export function readFileQuestions(runsDir: string): FileQuestion[] {
	let entries;
	try {
		entries = readdirSync(runsDir, { withFileTypes: true });
	} catch {
		return [];
	}
	const out: FileQuestion[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const path = join(runsDir, entry.name, "questions.json");
		if (!existsSync(path)) continue;
		try {
			const parsed = JSON.parse(readFileSync(path, "utf8")) as { questions?: FileQuestion[] };
			for (const question of parsed.questions ?? []) if (question?.questionId && question?.runId) out.push(question);
		} catch {
			/* 坏文件跳过：对账不该因为一个坏文件整体失败 */
		}
	}
	return out;
}

export function reconcileQuestions(fileQuestions: readonly FileQuestion[], fold: QuestionFold): QuestionReconcile {
	if (fold.status !== "ok") return { missing: [], mismatched: [], checked: 0 };
	const byId = new Map(fold.questions.map((question) => [question.questionId, question] as const));
	const missing: FileQuestion[] = [];
	const mismatched: { questionId: string; file: string; journal: string }[] = [];
	for (const question of fileQuestions) {
		const known = byId.get(question.questionId);
		if (!known) {
			missing.push(question);
			continue;
		}
		// 文件里的字面值与日志状态不一一对应，这里只比"三类终态"
		const fileState = question.state === "answered" || question.state === "cancelled" ? question.state : "open";
		if (fileState !== known.state) mismatched.push({ questionId: question.questionId, file: fileState, journal: known.state });
	}
	return { missing, mismatched, checked: fileQuestions.length };
}

export interface QuestionBackfillResult {
	readonly applied: number;
	readonly skipped: number;
	readonly errors: readonly string[];
}

/** 把"文件里有、日志里没有"的事实补进日志（默认不写，apply 才写）。 */
export async function backfillQuestions(
	port: OrchestrationPort,
	fileQuestions: readonly FileQuestion[],
	options: { apply?: boolean } = {},
): Promise<QuestionBackfillResult> {
	const fold = await port.journalQuestions();
	if (fold.status === "log-incomplete") return { applied: 0, skipped: 0, errors: [`日志不完整：${fold.reason}`] };
	const { missing } = reconcileQuestions(fileQuestions, fold);
	if (!options.apply) return { applied: 0, skipped: fold.questions.length, errors: [] };

	const errors: string[] = [];
	let applied = 0;
	for (const question of missing) {
		try {
			// 先补 asked（保留原始 createdAt 只能近似：日志时间由写入时刻决定，这里用当下）
			await port.recordQuestion({
				runId: question.runId,
				questionId: question.questionId,
				kind: "asked",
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
			});
			// 再按文件里的结论补终态事实（不回填就等于让已答/已取消的在迁移后复活）
			if (question.state === "answered") {
				await port.recordQuestion({
					runId: question.runId,
					questionId: question.questionId,
					kind: "answered",
					answer: question.answer ?? "",
				});
			} else if (question.state === "cancelled") {
				await port.recordQuestion({
					runId: question.runId,
					questionId: question.questionId,
					kind: "cancelled",
					reason: "backfilled",
				});
			}
			applied += 1;
		} catch (error) {
			errors.push(`${question.questionId}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return { applied, skipped: fold.questions.length, errors };
}
