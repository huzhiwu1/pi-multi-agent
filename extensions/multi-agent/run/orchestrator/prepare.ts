/**
 * 一次派发的"入场准备"：从 spec 推出 runId / runDir / 基线 commit / 恢复会话。
 *
 * 为什么从 `orchestrator.ts` 拆出来：这段是**纯输入解析**，不碰 board、不碰传输、不发事件，
 * 却和编排状态机挤在一个文件里，让那个文件长期贴着行数上限，也让人分不清
 * "哪些字段是派发前定的、哪些是跑动中被改的"。
 *
 * 契约：只读 spec 与注入的依赖，不写盘（runDir 由调用方在真正开始时创建）。
 * `baseline` 是**派发瞬间**的 HEAD——跑完再取就已经包含 agent 自己的改动了。
 */
import { join, resolve } from "node:path";
import { findPlanRunDir, planGateErrorForDir } from "../plan-approval.js";
import { randomUUID } from "node:crypto";
import { readRepositoryFacts } from "../../bridge/git.js";
import { resolveDispatchIntent } from "../../core/sandbox.js";
import { slug } from "../../core/shell.js";
import type { PrepOk, TaskSpec } from "../../core/types.js";
import { resolveSessionResume } from "../session-loop.js";

export interface PrepDeps {
	runsDir: string;
	/** 需要唯一 runId 的场景（scheduler / 事件流 / 验收 / 会话 / handoff） */
	uniqueId: boolean;
	/** 恢复同一个 run（问答答复）时沿用原 id */
	answeredRunId?: string;
	/** spec.answer 存在时为 true：恢复场景的会话解析规则不同 */
	resuming: boolean;
}

export function prepareSpec(spec: TaskSpec, baseCwd: string, deps: PrepDeps): PrepOk | { error: string } {
	const cwd = resolve(baseCwd, spec.cwd ?? ".");
	// 先判权限，再分配 run 元数据：否则被拒的派发也会留下目录。
	const dispatchIntent = resolveDispatchIntent(spec.sandbox, Boolean(spec.planOnly));
	if (!dispatchIntent.ok) return { error: dispatchIntent.error };
	const runId =
		deps.answeredRunId ||
		`${Date.now().toString(36)}-${slug(spec.name ?? spec.task)}${deps.uniqueId ? `-${randomUUID().slice(0, 8)}` : ""}`;
	const baseline = (() => {
		try {
			return readRepositoryFacts(cwd).head || undefined;
		} catch {
			return undefined;
		}
	})();
	const session = resolveSessionResume(spec.resume, cwd, deps.resuming);
	if (session.error !== undefined) return { error: session.error };
	// 上一轮的计划目录**只解析一次**：闸门与修订计数播种共用，避免两处各自猜 ref。
	// `spec.resume` 在真实路径里是 threadId，按名字查不到目录（实测漏判过一次）。
	const planOriginDir = spec.resumedFromDir ?? findPlanRunDir(spec.resume ?? "", deps.runsDir);
	// 审批是**派发闸门**，不是提示词：resume 一个计划未批准的 run 直接实现，这里拒掉。
	if (process.env.PI_DEBUG_PLAN_GATE)
		console.error(
			"[gate]",
			JSON.stringify({
				resume: spec.resume,
				resumedFromDir: spec.resumedFromDir,
				planOriginDir,
				planOnly: spec.planOnly,
				runsDir: deps.runsDir,
			}),
		);
	const planGate = spec.planOnly ? undefined : planGateErrorForDir(planOriginDir);
	if (planGate) return { error: planGate };
	return {
		cwd,
		sandboxKey: dispatchIntent.intent.sandbox,
		planOnly: dispatchIntent.intent.planOnly,
		runId,
		runDir: join(deps.runsDir, runId),
		taskId: spec.id,
		baseline,
		name: spec.name ?? slug(spec.task, 32),
		...session,
		...(planOriginDir ? { planOriginDir } : {}),
	};
}
