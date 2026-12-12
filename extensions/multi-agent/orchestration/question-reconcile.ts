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
	readonly worktree?: string;
	readonly createdAt?: number;
}

export interface QuestionReconcile {
	/** 文件里有、日志里没有：迁移后这些待答会消失，必须先回填。 */
	readonly missing: readonly FileQuestion[];
	/**
	 * 日志说 open、文件说已答/已取消：这是**双写丢终态**。
	 * 迁移后会永远催一个已经处理过的问题——所以它也必须回填（评审 Q4）。
	 */
	readonly staleOpen: readonly FileQuestion[];
	/**
	 * 日志里有 open、文件里根本没有：切到日志会**多催**（footer 显示一个用户看不到的问题）。
	 * 与 missing 对称，同样阻断切换（评审阻断项 1）。
	 */
	readonly journalOnly: readonly { readonly runId: string; readonly questionId: string }[];
	/** 两边结论冲突（都非 open 但不同）：终态不可改写，只报不改。 */
	readonly mismatched: readonly { readonly questionId: string; readonly file: string; readonly journal: string }[];
	readonly checked: number;
	/** 读不了的文件：不许静默跳过（评审 Q2），要能看见。 */
	readonly errors: readonly string[];
}

export function readFileQuestions(runsDir: string): { questions: FileQuestion[]; errors: string[] } {
	let entries;
	try {
		entries = readdirSync(runsDir, { withFileTypes: true });
	} catch (error) {
		return { questions: [], errors: [`$runsDir: ${error instanceof Error ? error.message : String(error)}`] };
	}
	const out: FileQuestion[] = [];
	const errors: string[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const path = join(runsDir, entry.name, "questions.json");
		if (!existsSync(path)) continue;
		try {
			const parsed = JSON.parse(readFileSync(path, "utf8")) as { questions?: FileQuestion[] };
			for (const question of parsed.questions ?? []) if (question?.questionId && question?.runId) out.push(question);
		} catch (error) {
			// 坏文件必须报出来：静默跳过会让"这个 run 的待答"在迁移时无声消失
			errors.push(`${entry.name}/questions.json: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return { questions: out, errors };
}

export function reconcileQuestions(
	fileQuestions: readonly FileQuestion[],
	fold: QuestionFold,
	errors: readonly string[] = [],
): QuestionReconcile {
	if (fold.status !== "ok") return { missing: [], staleOpen: [], journalOnly: [], mismatched: [], checked: 0, errors: [...errors] };
	// 键必须带 runId：questionId 是 run 域内唯一的（questions.ts 用 `${runId}:${revision}:${blocker}` 的哈希），
	// 不同 run 可能撞同一个短 id（评审 Q2）
	const byKey = new Map(fold.questions.map((question) => [`${question.runId}|${question.questionId}`, question] as const));
	const missing: FileQuestion[] = [];
	const staleOpen: FileQuestion[] = [];
	const mismatched: { questionId: string; file: string; journal: string }[] = [];
	for (const question of fileQuestions) {
		const known = byKey.get(`${question.runId}|${question.questionId}`);
		const fileState = question.state === "answered" || question.state === "cancelled" ? question.state : "open";
		if (!known) {
			missing.push(question);
			continue;
		}
		if (known.state === "open" && fileState !== "open") {
			staleOpen.push(question); // 双写丢了终态：必须补，否则迁移后永远催
			continue;
		}
		if (fileState !== known.state) mismatched.push({ questionId: question.questionId, file: fileState, journal: known.state });
	}
	// 反向：日志里 open 但文件里没有（文件被清过/双写多写）→ 切过去就会多催
	const fileKeys = new Set(fileQuestions.map((question) => `${question.runId}|${question.questionId}`));
	const journalOnly = fold.questions
		.filter((question) => question.state === "open" && !fileKeys.has(`${question.runId}|${question.questionId}`))
		.map((question) => ({ runId: question.runId, questionId: question.questionId }));
	return { missing, staleOpen, journalOnly, mismatched, checked: fileQuestions.length, errors: [...errors] };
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
	const { missing, staleOpen, errors: readErrors } = reconcileQuestions(fileQuestions, fold);
	if (!options.apply) return { applied: 0, skipped: fold.questions.length, errors: [...readErrors] };

	const errors: string[] = [...readErrors];
	let applied = 0;
	// 先补"缺终态"的：它们最危险（迁移后会永远催一个已处理的问题）
	for (const question of staleOpen) {
		try {
			if (question.state === "answered")
				await port.recordQuestion({
					runId: question.runId,
					questionId: question.questionId,
					kind: "answered",
					answer: question.answer ?? "",
				});
			else
				await port.recordQuestion({
					runId: question.runId,
					questionId: question.questionId,
					kind: "cancelled",
					reason: "backfilled",
				});
			applied += 1;
		} catch (error) {
			errors.push(`${question.questionId}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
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
				worktree: question.worktree,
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
