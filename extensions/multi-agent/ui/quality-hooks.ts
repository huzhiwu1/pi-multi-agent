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
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionState } from "../core/types.js";
import type { LifecycleEventBus } from "../core/lifecycle-bus.js";

export interface QualityFinding {
	runId: string;
	rule: string;
	detail: string;
}

/**
 * 完成门禁：两条规则，都是"报告自相矛盾"的信号（不是"验收通过"的判据——
 * 真正的拒绝要 ControlService 收口，见模块头）。
 * ① 报了 changedFiles 但 summary 是空的；
 * ② 报了 changedFiles 但工作区里那些路径**不存在**（拼错 / 凭空编 / 只读任务误报）。
 */
export function checkCompleted(
	event: { runId: string; summary: string; changedFiles: string[]; workspaceRoot?: string },
	exists: (path: string) => boolean = (path) => existsSync(path),
): QualityFinding | undefined {
	if (!event.changedFiles.length) return undefined;
	if (!event.summary.trim())
		return {
			runId: event.runId,
			rule: "completed-without-summary",
			detail: `改动了 ${event.changedFiles.length} 个文件但 summary 为空`,
		};
	// 相对路径要相对 run 的工作区解析，不是 Pi 的 process.cwd（评审 P2：两者经常不同）。
	const missing = event.changedFiles.filter((path) => !exists(event.workspaceRoot ? join(event.workspaceRoot, path) : path));
	if (missing.length)
		return { runId: event.runId, rule: "changed-files-missing", detail: `报告里的改动不存在：${missing.slice(0, 5).join("、")}` };
	return undefined;
}

/** 把 finding 追加到 run 目录的 quality-findings.jsonl（append-only，与 boundary 同款）。 */
export function recordFinding(runDir: string, finding: QualityFinding): void {
	try {
		mkdirSync(runDir, { recursive: true });
		appendFileSync(join(runDir, "quality-findings.jsonl"), `${JSON.stringify({ ...finding, ts: Date.now() })}\n`);
	} catch (error) {
		// 记录失败不影响派发，但必须留痕：quality-findings.jsonl 是门禁唯一输出，写不进去等于门禁静默失效。
		console.warn(`[pi-multi-agent] quality finding 写入失败（${runDir}）：${error instanceof Error ? error.message : String(error)}`);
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
