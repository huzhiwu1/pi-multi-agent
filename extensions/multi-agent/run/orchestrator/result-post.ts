/**
 * 一次 transport 尝试结束后的收尾：把「这次实际用了哪套能力、审计了哪些根」写进结果。
 *
 * 为什么独立成文件：orchestrator.ts 已超 eslint 上限，而这段逻辑只依赖 result/spec 与
 * 两个纯函数，搬出来不改变调用顺序——收尾必须在写 meta 之前，否则回执拿不到这些字段。
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ReportEnvelope, RunResult, TaskSpec } from "../../core/types.js";
import { parseAgentReport } from "../../core/report.js";
import { collectFacts } from "../../core/facts.js";
import { readReportArtifact, updateMeta, writeReportArtifact } from "../../store/runs.js";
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
	// withMcp 授予留痕：codex 只审计不投递（没有 --mcp-config），回执靠它回答「当时到底给没给」。
	if (spec.withMcp?.length) result.capability = { granted: [...spec.withMcp] };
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

/** 协议传输复用原 runner 的产物契约：原始答复、权威报告与命令必须分别可核验。 */
export function persistProtocolReportArtifacts(result: RunResult): ReportEnvelope {
	const report = parseAgentReport(result.lastMessage) ?? {};
	const proseAnswer = result.lastMessage.trimStart() && !result.lastMessage.trimStart().startsWith("{");
	const body = proseAnswer ? result.lastMessage : typeof report.report === "string" ? report.report : result.lastMessage;
	const envelope: ReportEnvelope = {
		schemaVersion: 1,
		status: result.status,
		summary: typeof report.summary === "string" ? report.summary : result.error || `${result.name}: ${result.status}`,
		reportChars: [...body].length,
		artifacts: [],
		truncatedFields: result.truncated ? ["diagnostics.events"] : [],
		partial: true,
		complete: false,
	};
	try {
		let raw = readReportArtifact({ ...result, reportRef: undefined, integrity: undefined });
		if (raw === undefined && existsSync(join(result.runDir, "last.md"))) throw new Error("Cannot verify last.md");
		const mismatch = raw !== undefined && Boolean(result.lastMessage) && raw.trim() !== result.lastMessage.trim();
		const complete =
			["completed", "awaiting"].includes(result.status) &&
			result.exitCode === 0 &&
			Boolean(result.lastMessage.trim()) &&
			report.status !== "partial" &&
			!mismatch &&
			!result.bridgeError;
		if (raw === undefined) {
			envelope.artifacts.push(writeReportArtifact(result.runDir, "raw-response", "last.md", result.lastMessage, complete));
			raw = result.lastMessage;
		} else {
			// 不覆盖事件流已经写下的原始字节，只核验并登记。
			envelope.artifacts.push(writeReportArtifact(result.runDir, "raw-response", "last.md", raw, complete, true));
		}
		if (mismatch)
			envelope.artifacts.push(writeReportArtifact(result.runDir, "raw-response", "response.md", result.lastMessage, complete));
		envelope.artifacts.push(writeReportArtifact(result.runDir, "report", "report.md", body, complete));
		envelope.artifacts.push(
			writeReportArtifact(result.runDir, "commands", "commands.json", JSON.stringify(result.commands, null, 2), complete),
		);
		envelope.complete = complete;
		envelope.partial = !complete;
	} catch (error) {
		for (const artifact of envelope.artifacts) artifact.complete = false;
		result.bridgeError = [
			result.bridgeError,
			`report artifact persistence failed: ${error instanceof Error ? error.message : String(error)}`,
		]
			.filter(Boolean)
			.join("; ");
	}
	return envelope;
}

/** 终态 meta 的单一写入点：回执/看板都读它，散在调用点会出现"结果有、磁盘没有"的窗口。 */
export function writeSettledMeta(runDir: string, res: RunResult, injected: unknown, handoffId?: string, baseline?: string): void {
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
		// 基线 commit 进 meta：排错时能回答"改动相对哪个 HEAD"，也是 I-026 的代码侧止血。
		...(baseline ? { baseline } : {}),
		// 提问身份必须落盘：恢复时 `current()` 用它判断「这个问题还对得上当前 run」。
		// 漏了这两个字段，awaiting 会立刻被判过期（实测：回答时报 revision 已过期）。
		...(res.questionId ? { questionId: res.questionId, questionRevision: res.questionRevision } : {}),
	} as Parameters<typeof updateMeta>[1]);
}

/**
 * 提问落地 + 界面刷新。
 *
 * finish() 在纯函数层（拿不到 ctx），而 footer 的「?N 待答」只在渲染时算——
 * 不重绘就一直是旧数字（实测：文件里 0 个 open 问题，footer 还显示 ?1）。
 * 合成一个函数是为了让编排层保持一行调用，不因此越过 eslint 的 max-lines。
 */
export async function settleAwaiting(
	result: RunResult,
	finish: () => void | Promise<void>,
	refresh?: (ctx: unknown) => void,
	ctx?: unknown,
): Promise<void> {
	await finish();
	if (result.status === "awaiting") refresh?.(ctx);
}

/**
 * 一次 attempt 的入参：把「问题上下文」与「校验上下文」的拼装收在一处。
 *
 * 提到这里不只是为了行数——这两块字段（questionWorktree/questionTask）是提问功能
 * 与编排层之间唯一的契约，散在 400 行的闭包里时没人找得到。
 */
export function attemptContext(args: {
	lease?: unknown;
	questions: boolean;
	repairing: boolean;
	worktree?: string;
	spec: TaskSpec;
	runCwd: string;
	agent: TaskSpec["agent"];
	profileName: string;
	binPath?: string;
	validation?: unknown;
	onModelFallback: (reason: string) => void;
	reportOnly: boolean;
}): Record<string, unknown> {
	return {
		...(args.lease ? { lease: args.lease } : {}),
		...(args.questions && !args.repairing
			? {
					questionWorktree: args.worktree,
					questionTask: {
						...args.spec,
						cwd: args.runCwd,
						agent: args.agent,
						profile: args.profileName,
						binPath: args.spec.binPath ?? args.binPath,
					},
				}
			: {}),
		validation: args.validation,
		onModelFallback: args.onModelFallback,
		reportOnly: args.reportOnly,
	};
}
