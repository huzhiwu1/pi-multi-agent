/**
 * 一次 transport 尝试结束后的收尾：把「这次实际用了哪套能力、审计了哪些根」写进结果。
 *
 * 为什么独立成文件：orchestrator.ts 已超 eslint 上限，而这段逻辑只依赖 result/spec 与
 * 两个纯函数，搬出来不改变调用顺序——收尾必须在写 meta 之前，否则回执拿不到这些字段。
 */
import { randomUUID } from "node:crypto";
import type { RunResult, TaskSpec } from "../../core/types.js";
import { collectFacts } from "../../core/facts.js";
import { updateMeta } from "../../store/runs.js";
import { ensureSessionMetadata } from "../../store/receipt.js";

export interface ResultPostProcessInput {
	result: RunResult;
	spec: TaskSpec;
	sandboxMode: string;
	runCwd: string;
	runDir: string;
	/** baseline 校验上下文；缺失表示本次没开严格验收 */
	validation?: { baseline: { root?: string; error?: unknown } };
	promptHash?: string;
	/** 由调用方算好传入：nativeInventory 依赖 profile 与 configDir，不适合在这里重算 */
	nativeInventory: RunResult["nativeInventory"];
}

/** 结果字段 + meta 的一次性补齐。调用点必须仍在 finalize 之前。 */
export function applyResultPostProcess(input: ResultPostProcessInput): void {
	const { result, spec, sandboxMode, runCwd, runDir, validation, promptHash, nativeInventory } = input;
	result.nativeInventory = nativeInventory;
	if (spec.roots?.length && sandboxMode !== "read-only") {
		const auditedRoot = validation?.baseline.error ? undefined : validation?.baseline.root;
		result.auditedRoots = auditedRoot ? [auditedRoot] : [];
		result.factsDigest = spec.facts?.length
			? collectFacts(runCwd, spec.facts).facts.map(
					(fact) => `${fact.ref.path}:${fact.lines[0]}-${fact.lines[1]}=${fact.sha256.slice(0, 12)}`,
				)
			: undefined;
		result.unauditedRoots = [...new Set([...(auditedRoot ? [] : [runCwd]), ...spec.roots])].filter((root) => root !== auditedRoot);
	}
	if (promptHash) updateMeta(runDir, { promptHash });
	// attemptId 只在开了验收时分配：它标识"这次尝试的校验产物"，没有校验就没有身份。
	if (validation) result.attemptId ??= randomUUID();
}

/** 终态 meta 的单一写入点：回执/看板都读它，散在调用点会出现"结果有、磁盘没有"的窗口。 */
export function writeSettledMeta(runDir: string, res: RunResult, injected: unknown, handoffId?: string): void {
	if (res.turns !== undefined) ensureSessionMetadata(res);
	res.injected = injected as RunResult["injected"];
	if (handoffId) res.handoffId = handoffId;
	updateMeta(runDir, {
		injected,
		reportRepairs: res.reportRepairs,
		structured: res.structured,
		...(res.turns === undefined ? {} : { turns: res.turns }),
		...(res.status === "awaiting" && res.steering?.length ? { steering: res.steering } : {}),
		integrity: res.integrity,
		reportRef: res.reportRef,
		status: res.status,
		error: res.error,
		// 提问身份必须落盘：恢复时 `current()` 用它判断「这个问题还对得上当前 run」。
		// 漏了这两个字段，awaiting 会立刻被判过期（实测：回答时报 revision 已过期）。
		...(res.questionId ? { questionId: res.questionId, questionRevision: res.questionRevision } : {}),
	} as Parameters<typeof updateMeta>[1]);
}
