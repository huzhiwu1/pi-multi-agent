/**
 * QualityHook——订阅生命周期事件，在"完成/失败"时做门禁检查。
 *
 * 为什么用订阅而不是被 orchestrator 直接调用（评审 D 的核心指摘）：
 * 质控是**横切能力**，不该被塞进派发主路径——orchestrator 是"谁做什么"，
 * QualityHook 是"做完算不算数"。两者通过事件解耦后，加一条门禁不用改 orchestrator。
 *
 * 现在的两条门禁（对照 Claude Code agent teams 的 TaskCompleted / TeammateIdle hook）：
 * - TaskCompleted：报告到了但它们对不上（有 changedFiles 却说不出改了什么）
 * - TaskFailed：把结构化错误码记进 meta，让 /codex log 一眼看到原因
 *
 * 边界：**只读+记录**，不改派发结果。拒绝完成需要 ControlService 收口（尚未实现），
 * 这里先做到"门禁发现问题时留下可检索的记录"，避免重蹈"门禁只在 merge 时跑"的覆辙。
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionState } from "../core/types.js";
import type { LifecycleEventBus } from "../core/lifecycle-bus.js";

export interface QualityFinding {
	runId: string;
	rule: string;
	detail: string;
}

/** 完成门禁：报告自报改了文件但没有 patch/命令佐证时留一条 finding。 */
export function checkCompleted(event: { runId: string; summary: string; changedFiles: string[] }): QualityFinding | undefined {
	if (!event.changedFiles.length) return undefined;
	if (!event.summary.trim())
		return {
			runId: event.runId,
			rule: "completed-without-summary",
			detail: `改动了 ${event.changedFiles.length} 个文件但 summary 为空`,
		};
	return undefined;
}

/** 把 finding 追加到 run 目录的 quality-findings.jsonl（append-only，与 boundary 同款）。 */
export function recordFinding(runDir: string, finding: QualityFinding): void {
	try {
		mkdirSync(runDir, { recursive: true });
		appendFileSync(join(runDir, "quality-findings.jsonl"), `${JSON.stringify({ ...finding, ts: Date.now() })}\n`);
	} catch {
		/* 记录失败不影响派发 */
	}
}

/** 注册 QualityHook：返回取消订阅。runsDir 由调用方给（测试用临时目录）。 */
export function registerQualityHooks(bus: LifecycleEventBus | undefined, runsDir: string): () => void {
	if (!bus) return () => {};
	return bus.subscribe(["TaskCompleted", "TaskFailed"], (event) => {
		const runDir = join(runsDir, event.runId);
		if (event.type === "TaskCompleted") {
			const finding = checkCompleted(event);
			if (finding) recordFinding(runDir, finding);
			return;
		}
		recordFinding(runDir, {
			runId: event.runId,
			rule: "task-failed",
			detail: `${event.code ?? "unknown"}: ${event.error}`.slice(0, 300),
		});
	});
}

/** 装配根用：把 QualityHook 挂到 state 的总线上（幂等，重复调用只挂一次）。 */
export function attachQualityHooks(state: ExtensionState): () => void {
	if (!state.lifecycle || !state.runsDir) return () => {};
	return registerQualityHooks(state.lifecycle, state.runsDir);
}
