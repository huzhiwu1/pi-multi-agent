/**
 * 把三个边界取证钩子收成一次调用——给 orchestrator 省行数，也让"取证在哪三个点"集中可见。
 *
 * 对应 ARCHITECTURE-V4 §3.1 的 spawn / connect / report 三个边界。任何一个钩子抛错都不能
 * 影响派发（钩子内部已 try/catch，这里再兜一层：取证是诊断手段，不是主路径）。
 */
import { readSubmittedReport } from "../../core/report-tool.js";
import { readMessages } from "../../core/message-channel.js";
import { BOUNDARY_CODES, formatBoundaryError, formatBoundaryMeta } from "../../core/boundary-codes.js";
import { leftoverNotesFor } from "../stale-worktree.js";
import type { TaskSpec } from "../../core/types.js";
import { discover, newIdentity, prepareAttemptId } from "../../core/run-identity.js";
import { updateMeta } from "../../store/run-meta.js";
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

/**
 * spawn 阶段失败的**结构化错误**——Pi 拿到的不是一句中文，而是 `CODE: 说明: agent=… profile=…`。
 * 为什么收在这里：orchestrator 已顶到 eslint 行数上限；而且"失败怎么说"本来就属于边界取证这一层。
 */
export function spawnFailure(error: string, agent: string, profile: string, sandbox: string | undefined): string {
	return formatBoundaryError(BOUNDARY_CODES.SPAWN_FAILED, `${error} ${formatBoundaryMeta(agent, profile, sandbox ?? "workspace")}`);
}

/**
 * Fencing：复用 run 目录前先确认没有另一个活着的 attempt 在写它。
 * 返回错误字符串表示**拒绝派发**（§3.4：旧写者存活且 attemptId 不同）。
 * 放行时顺便登记本次身份，供下一轮 discover 判断。
 */
export function fenceRun(runDir: string, attemptId: string): string | undefined {
	const result = discover(runDir, attemptId);
	if (!result.reusable) return result.reason ?? "run 目录被另一个仍在运行的 attempt 占用";
	try {
		updateMeta(runDir, newIdentity(attemptId, process.pid) as never);
	} catch (error) {
		// 身份登记失败要留痕：否则下一轮 discover 看到"无身份"直接放行，
		// fencing 静默失效（评审 P1：双层静默违反不变量③）。
		connectHook(runDir, ["identity"], []);
		spawnHook(runDir, `identity-write-failed: ${error instanceof Error ? error.message : String(error)}`, null, 0);
	}
	return undefined;
}

/**
 * fencing + 续跑注记一次做完——orchestrator 已顶到行数上限。
 *
 * attemptId 必须**每次派发唯一**（`<runId>@<ts>-<pid>`），不能直接用 runId：
 * runId 在 resume/重派时是同一个值，discover() 看到 "attemptId 相同" 就永远放行，
 * 于是"旧写者还活着"这条 fencing 分支从来不会触发——等于 fencing 没做（评审 P0）。
 */
export function prepareRunDir(spec: TaskSpec, runDir: string, runId: string, worktree: string | undefined): string | undefined {
	const attemptId = prepareAttemptId(runId);
	const fenced = fenceRun(runDir, attemptId);
	if (fenced) return fenced;
	applyResumeNotes(spec, worktree, runDir);
	return undefined;
}
