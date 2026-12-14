/**
 * 把三个边界取证钩子收成一次调用——给 orchestrator 省行数，也让"取证在哪三个点"集中可见。
 *
 * 对应 ARCHITECTURE-V4 §3.1 的 spawn / connect / report 三个边界。任何一个钩子抛错都不能
 * 影响派发（钩子内部已 try/catch，这里再兜一层：取证是诊断手段，不是主路径）。
 */
import { carryPlanRevisions } from "../plan-approval.js";
import { readSubmittedReport } from "../../core/report-tool.js";
import { isSent, markSent, readMessages } from "../../core/message-channel.js";
import { BOUNDARY_CODES, formatBoundaryError, formatBoundaryMeta } from "../../core/boundary-codes.js";
import { leftoverNotesFor } from "../stale-worktree.js";
import type { TaskSpec } from "../../core/types.js";
import { discover, newIdentity, prepareAttemptId, readIdentity, writeIdentity } from "../../core/run-identity.js";
import { connectHook, reportHook, spawnHook } from "../../core/boundary-evidence.js";

/**
 * spawn 边界：派发开始。
 *
 * 这里记的是"**已经通过 fencing，进程即将拉起**"，不是进程退出码——传 exitCode=0 表示
 * "启动这一步没失败"。原先传 null 会被判成 ok=false，于是每次派发都留一条假的失败记录，
 * 真出问题时反而分不清（端到端验证时发现）。
 */
export function markSpawn(runDir: string): void {
	spawnHook(runDir, "", 0, 0);
}

/** connect 边界：MCP 挂载完成后，记录预期与实际（当前实际=装配结果，agent 侧对账待补）。 */
export function markConnect(runDir: string, servers: string[] | undefined): void {
	const actual = servers ?? [];
	connectHook(runDir, actual, actual);
}

/**
 * report 边界：结算时记录两条事实——
 * ① report.json 是否真的落盘（对账的"结果在不在"）；
 * ② 把本次 attempt 的 identity 标成 done（否则 fencing 会把"我自己刚跑完的目录"当成被占用）。
 */
export function markReport(runDir: string, failure?: string): void {
	// 失败时把**原因**一起写进取证：一条记录要能回答"哪里断的 + 为什么断"，
	// 只写"未收到 report.json"等于说了一半（实测 SDK turn failed 那次就是这种半句话）。
	reportHook(runDir, readSubmittedReport(runDir) !== undefined, failure);
	const identity = readIdentity(runDir);
	if (identity) writeIdentity(runDir, { ...identity, status: "done" });
}

/**
 * 续跑（或复用 run 目录）时，把上一轮残留与未答消息一并写进 brief 的 notes。
 * 消息队列是"上一轮到底问了什么、发现了什么"的唯一真相——不读它，agent 只能重新问一遍。
 */
export function applyResumeNotes(spec: TaskSpec, worktree: string | undefined, runDir: string): void {
	const prior = readMessages(runDir).filter(
		(message) =>
			!isSent(runDir, message.id) &&
			(message.from === "lead" || message.type === "discovery" || (message.type === "blocker" && !message.replyTo)),
	);
	const notes = leftoverNotesFor(worktree, runDir) ?? [];
	if (prior.length) {
		notes.push("## 上一轮的消息", ...prior.slice(0, 5).map((message) => `- [${message.type}] ${message.body.slice(0, 200)}`));
		// 注入 brief 就是这条路径的投递边界；标记后即使多次 resume 也不会重放同一条消息。
		for (const message of prior.slice(0, 5)) markSent(runDir, message.id, "brief");
	}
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
export function fenceRun(runDir: string, attemptId: string, jobId?: string): string | undefined {
	const result = discover(runDir, attemptId);
	if (!result.reusable) return result.reason ?? "run 目录被另一个仍在运行的 attempt 占用";
	// 身份登记失败 → **拒绝派发**：写不进身份就无法保证单一写者，
	// 下一轮 discover 会当成"无身份"放行，fencing 直接失明（评审 P1）。
	const identity = newIdentity(attemptId, process.pid, undefined, jobId);
	const written = writeIdentity(runDir, identity);
	if (!written) {
		spawnHook(runDir, `identity-write-failed: attempt=${attemptId}`, null, 0);
		return `无法登记本次 attempt 的身份（attempt.json 写不进去）：fencing 依赖它保证单一写者。先修好 ${runDir}/attempt.json 的权限或磁盘，再派发。`;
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
export function prepareRunDir(
	spec: TaskSpec,
	runDir: string,
	runId: string,
	worktree: string | undefined,
	planOriginDir?: string,
): string | undefined {
	const attemptId = prepareAttemptId(runId);
	const fenced = fenceRun(runDir, attemptId, spec.jobId);
	if (fenced) return fenced;
	markSpawn(runDir); // 边界取证三钩子之一：派发起点（fencing 通过之后才算真的开始了）
	applyResumeNotes(spec, worktree, runDir);
	// 修订次数跨 run 延续：否则 resume 新建 runDir → revisions 归零 → 3 轮封顶失效（I-092）。
	// 来源目录由 prepareSpec 解析一次后经 PrepOk 带下来（`spec.resume` 是 threadId，猜不出目录）。
	carryPlanRevisions(runDir, planOriginDir);
	return undefined;
}
