/**
 * 续跑（resume）而不是从 0 开始：找到上次那个 run，用它的会话标识重新派发。
 *
 * 为什么单独一个模块：`/codex resume` 命令与 `delegate({resumeRun})` 都要用同一套判定——
 * 哪个 run、能不能续、续的时候该带哪个 id（codex=threadId，qoder=sessionId）。
 * 判定写在一处，避免两处口径漂移（本仓库历史上多次因此返工）。
 *
 * 边界：只读磁盘上的 `attempt.json` / `receipt.json` / `briefing.md` / `interrupted.json`，不改任何文件。
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { RUNS_DIR } from "./config.js";
import { readIdentity } from "./run-identity.js";
import { readReceipt } from "../store/receipt.js";

export interface ResumableRun {
	runId: string;
	runDir: string;
	agent: "codex" | "qoder";
	profile?: string;
	/** 续跑标识：codex=threadId，qoder=sessionId */
	resume: string;
	briefingPath?: string;
	/** 上次是"退出中止"还是"未结账"（决定提示措辞） */
	interrupted: boolean;
}

/**
 * 选一个可以续跑的 run。
 *
 * `latest` 的语义刻意限死：**只挑"没有回执或被标为 interrupted"的最近 run**。
 * 否则"继续上面的任务"会去续一个早就成功结束的任务，那比不续更糟。
 */
export function findResumableRun(selector: string, runsDir = RUNS_DIR): { run?: ResumableRun; error?: string } {
	const want = (selector ?? "").trim();
	if (!want) return { error: "需要 run-id 或 latest" };
	let names: string[];
	try {
		names = readdirSync(runsDir);
	} catch {
		return { error: `读不到 run 目录：${runsDir}` };
	}
	const candidates = names
		.filter((name) => (want === "latest" ? true : name === want || name.startsWith(`${want}-`) || name.includes(want)))
		.map((name) => ({
			name,
			dir: join(runsDir, name),
			at: (() => {
				try {
					return statSync(join(runsDir, name)).mtimeMs;
				} catch {
					return 0;
				}
			})(),
		}))
		.sort((a, b) => b.at - a.at);
	if (!candidates.length) return { error: `没有匹配 ${want} 的 run` };

	for (const candidate of candidates) {
		// 会话 id 的真源是身份文件（派发期就写，run 被打断时还没有回执）；
		// 回执只用来补 agent/profile——老 run 没有身份文件时两者都缺，按 codex 默认处理。
		const identity = readIdentity(candidate.dir);
		const receipt = readReceipt(candidate.dir);
		const resume = identity?.threadId ?? receipt?.evidence?.threadId ?? receipt?.resumedFrom;
		if (!resume) continue;
		const hasReceipt = existsSync(join(candidate.dir, "receipt.json"));
		const interrupted = existsSync(join(candidate.dir, "interrupted.json"));
		// latest 只挑"被打断/未结账"的；显式指定 run-id 时允许续任何有会话标识的 run
		if (want === "latest" && !interrupted && hasReceipt) continue;
		const agent = receipt?.agent === "qoder" ? "qoder" : "codex";
		const briefingPath = join(candidate.dir, "briefing.md");
		return {
			run: {
				runId: candidate.name,
				runDir: candidate.dir,
				agent,
				...(receipt?.profile ? { profile: receipt.profile } : {}),
				resume,
				...(existsSync(briefingPath) ? { briefingPath } : {}),
				interrupted,
			},
		};
	}
	const latestHint = "最近没有处于被打断/未结账状态的 run 可续";
	return { error: want === "latest" ? latestHint : `${want} 没有可续的会话标识（attempt.json / 回执里都没有 threadId）` };
}

/**
 * 把"要续跑的 run"写进派发参数。
 *
 * 为什么在这里：`ui/tools.ts` 已经贴着 450 行上限，而这段是**纯字段映射 + 一条业务规则**
 * （带新问题时用新问题，别把原任务再跑一遍），属于续跑本身，不该挤在工具入口里。
 * `resumedFromDir` 是给审批闸门用的：threadId 反查不到 run 目录。
 */
export function applyResumeTarget(
	p: { task?: unknown; agent?: string; resume?: string; resumedFromDir?: string; profile?: string },
	resumed: ResumableRun,
): void {
	p.task = (typeof p.task === "string" && p.task.trim() ? p.task : undefined) ?? continuationPrompt(resumed);
	p.agent = resumed.agent;
	p.resume = resumed.resume;
	p.resumedFromDir = resumed.runDir;
	if (resumed.profile && !p.profile) p.profile = resumed.profile;
}

/**
 * 续跑时给 agent 的任务文本。
 *
 * 关键不是"重述任务"，而是**禁止从 0 开始**：会话历史已经在 resume 里带过去了，
 * 再让它重读一遍原始需求，它会把已完成的工作再做一遍（实测过：重派一次把已完成的重构又改了一次）。
 */
export function continuationPrompt(run: ResumableRun): string {
	return [
		"这是**续跑**，不是新任务：上一轮因为 Pi 退出被中止，会话历史已随 resume 带过来。",
		run.briefingPath ? `原始任务书在 ${run.briefingPath}，需要时可读，但**不要从 0 开始**。` : "",
		`先确认已经完成了哪些步骤（上一轮进度在 ${join(run.runDir, "progress.log")}），再接着做完剩下的部分。`,
		"已经改对的文件不要重复修改；如果发现上一轮的改动是半成品，补齐它而不是推翻重做。",
		"最后按 brief 第 7 节的 JSON 契约回报。",
	]
		.filter(Boolean)
		.join("\n");
}
