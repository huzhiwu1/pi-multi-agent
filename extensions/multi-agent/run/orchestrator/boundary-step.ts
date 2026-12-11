/**
 * 把三个边界取证钩子收成一次调用——给 orchestrator 省行数，也让"取证在哪三个点"集中可见。
 *
 * 对应 ARCHITECTURE-V4 §3.1 的 spawn / connect / report 三个边界。任何一个钩子抛错都不能
 * 影响派发（钩子内部已 try/catch，这里再兜一层：取证是诊断手段，不是主路径）。
 */
import { readSubmittedReport } from "../../core/report-tool.js";
import { readMessages } from "../../core/message-channel.js";
import { leftoverNotesFor } from "../stale-worktree.js";
import type { TaskSpec } from "../../core/types.js";
import { connectHook, reportHook, spawnHook } from "../../core/boundary-evidence.js";

/** spawn 边界：派发开始。 */
export function markSpawn(runDir: string): void {
	spawnHook(runDir, "", null, 0);
}

/** connect 边界：MCP 挂载完成后，记录预期与实际（当前实际=装配结果，agent 侧对账待补）。 */
export function markConnect(runDir: string, servers: string[] | undefined): void {
	const actual = servers ?? [];
	connectHook(runDir, actual, actual);
}

/** report 边界：结算时 report.json 是否真的落盘——对账的"结果在不在"。 */
export function markReport(runDir: string): void {
	reportHook(runDir, readSubmittedReport(runDir) !== undefined);
}

/**
 * 续跑（或复用 run 目录）时，把上一轮残留与未答消息一并写进 brief 的 notes。
 * 消息队列是"上一轮到底问了什么、发现了什么"的唯一真相——不读它，agent 只能重新问一遍。
 */
export function applyResumeNotes(spec: TaskSpec, worktree: string | undefined, runDir: string): void {
	const prior = readMessages(runDir).filter((m) => m.type === "discovery" || (m.type === "blocker" && !m.replyTo));
	const notes = leftoverNotesFor(worktree, runDir) ?? [];
	if (prior.length) notes.push("## 上一轮的消息", ...prior.slice(0, 5).map((m) => `- [${m.type}] ${m.body.slice(0, 200)}`));
	spec.leftoverNotes = notes;
}
