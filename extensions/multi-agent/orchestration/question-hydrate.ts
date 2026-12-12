/**
 * 提问读端迁移的"切换判据"（迁读端的最后一道闸）。
 *
 * 为什么需要单独一步：`questions.ts` 的 `open/current` 是**同步**，而日志是异步。
 * 直接改异步会波及 footer、alt+a、/codex answer 三处调用点；先做"异步算一次快照"更安全。
 *
 * 核心判据（错一步就会让待答凭空消失）：
 * 1. 日志损坏 → 留在文件源；
 * 2. 文件里有、日志没有（missing）→ 留在文件源（切过去就少了这些待答）；
 * 3. 日志说 open、文件说已答（staleOpen）→ 留在文件源（切过去会永远催）；
 * 4. 结论冲突（mismatched）→ 留在文件源（谁对谁错不猜）。
 *
 * 只有全部为 0 才允许 `source: "journal"`。**任何不确定都退回文件并给出可读告警**——
 * 宁可暂时不迁移，也不能让用户的问题在界面上消失。
 */
import type { OrchestrationPort } from "./port.js";
import type { QuestionFold, QuestionState } from "./question-journal.js";
import { readFileQuestions, reconcileQuestions, type FileQuestion } from "./question-reconcile.js";

export interface HydrateResult {
	/** 快照来源：journal = 已切换到日志；file = 仍在文件源（附 warnings 说明原因）。 */
	readonly source: "journal" | "file";
	readonly journal: readonly QuestionState[];
	readonly file: readonly FileQuestion[];
	readonly warnings: readonly string[];
}

export async function hydrateQuestions(port: Pick<OrchestrationPort, "journalQuestions">, runsDir: string): Promise<HydrateResult> {
	const read = readFileQuestions(runsDir);
	const warnings: string[] = [...read.errors];
	let fold: QuestionFold;
	try {
		fold = await port.journalQuestions();
	} catch (error) {
		// 端口没开/只读实例读不到：留在文件源，不静默切成空
		return {
			source: "file",
			journal: [],
			file: read.questions,
			warnings: [...warnings, `读日志失败：${error instanceof Error ? error.message : String(error)}`],
		};
	}
	if (fold.status === "log-incomplete") {
		return { source: "file", journal: [], file: read.questions, warnings: [...warnings, `日志不完整：${fold.reason}`] };
	}
	const recon = reconcileQuestions(read.questions, fold, []);
	if (recon.missing.length > 0) warnings.push(`日志里缺 ${recon.missing.length} 条提问（先跑 backfill）`);
	if (recon.staleOpen.length > 0) warnings.push(`${recon.staleOpen.length} 条日志说待答、文件说已处理（先跑 backfill）`);
	if (recon.mismatched.length > 0) warnings.push(`${recon.mismatched.length} 条结论冲突（需人工确认）`);
	const clean = recon.missing.length === 0 && recon.staleOpen.length === 0 && recon.mismatched.length === 0 && read.errors.length === 0;
	return { source: clean ? "journal" : "file", journal: fold.questions, file: read.questions, warnings };
}
