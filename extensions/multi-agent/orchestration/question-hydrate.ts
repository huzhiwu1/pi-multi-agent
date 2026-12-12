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
import { statSync } from "node:fs";
import { join } from "node:path";
import { readdirSync } from "node:fs";
import { readFileQuestions, reconcileQuestions, type FileQuestion } from "./question-reconcile.js";

export interface HydrateResult {
	/** 快照来源：journal = 已切换到日志；file = 仍在文件源（附 warnings 说明原因）。 */
	readonly source: "journal" | "file";
	readonly journal: readonly QuestionState[];
	readonly file: readonly FileQuestion[];
	readonly warnings: readonly string[];
	/** 读后纪元：同步读端只接受与当前文件纪元相同的日志快照。 */
	readonly epoch: string;
}

/**
 * 文件"纪元"：所有 questions.json 的 (路径,mtime,size) 摘要。
 *
 * 为什么需要：hydrate 是**异步**读日志，期间用户可能刚提了一个新问题（文件已写、日志还没写）。
 * 读前读后纪元不同就说明这份快照已经过期——必须留在文件源，否则新问题会消失（评审阻断项 2）。
 */
export function questionsFileEpoch(runsDir: string): string {
	try {
		return readdirSync(runsDir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => {
				const path = join(runsDir, entry.name, "questions.json");
				try {
					const stat = statSync(path);
					return `${entry.name}:${stat.mtimeMs}:${stat.size}`;
				} catch {
					return `${entry.name}:-`;
				}
			})
			.sort()
			.join("|");
	} catch {
		return "";
	}
}

export async function hydrateQuestions(port: Pick<OrchestrationPort, "journalQuestions">, runsDir: string): Promise<HydrateResult> {
	const epochBefore = questionsFileEpoch(runsDir);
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
			epoch: questionsFileEpoch(runsDir),
		};
	}
	if (fold.status === "log-incomplete") {
		return {
			source: "file",
			journal: [],
			file: read.questions,
			warnings: [...warnings, `日志不完整：${fold.reason}`],
			epoch: questionsFileEpoch(runsDir),
		};
	}
	const epochAfter = questionsFileEpoch(runsDir);
	const recon = reconcileQuestions(read.questions, fold, []);
	if (epochAfter !== epochBefore) {
		// 读日志期间文件变了：这份快照必然缺新问题
		return {
			source: "file",
			journal: fold.questions,
			file: read.questions,
			warnings: ["hydrate 期间提问文件发生变化，本轮不切换"],
			epoch: epochAfter,
		};
	}
	if (recon.journalOnly.length > 0) warnings.push(`日志里多出 ${recon.journalOnly.length} 条文件没有的待答（切过去会多催）`);
	if (recon.missing.length > 0) warnings.push(`日志里缺 ${recon.missing.length} 条提问（先跑 backfill）`);
	if (recon.staleOpen.length > 0) warnings.push(`${recon.staleOpen.length} 条日志说待答、文件说已处理（先跑 backfill）`);
	if (recon.mismatched.length > 0) warnings.push(`${recon.mismatched.length} 条结论冲突（需人工确认）`);
	if (recon.incomplete.length > 0)
		warnings.push(
			`${recon.incomplete.length} 条日志事实缺读端字段（${[...new Set(recon.incomplete.flatMap((item) => item.fields))].join("/")}）——先跑 backfill`,
		);
	const clean =
		recon.missing.length === 0 &&
		recon.staleOpen.length === 0 &&
		recon.journalOnly.length === 0 &&
		recon.mismatched.length === 0 &&
		// 字段不全也算不干净：状态一致但 kind 缺失时，待裁决会被 current() 判死（实测）
		recon.incomplete.length === 0 &&
		read.errors.length === 0;
	return { source: clean ? "journal" : "file", journal: fold.questions, file: read.questions, warnings, epoch: epochAfter };
}
