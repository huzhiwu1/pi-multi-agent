/**
 * 前台回传和后台任务通知共用报告渲染，避免正文与完整性索引分叉。
 * 这里可读取 store 校验过的产物，core 仍只负责报告契约。
 * UI 从这里转发，后台完成流程因此无需加载 UI 层。
 */
import { existsSync } from "node:fs";
import type { ReportEnvelope, ReportRenderOptions, ReportRenderResult, RunResult } from "../core/types.js";
import { MAX_INLINE_REPORT_CHARS, MIN_REPORT_CHARS, OUTPUT_CHARS } from "../core/config.js";
import { clip, weightOf } from "../core/shell.js";
import { readReportArtifact, readVerifiedArtifact } from "../store/runs.js";
import { resolve } from "node:path";

import { parseAgentReport } from "../core/report.js";
import { sandboxNetworkHint } from "../core/sandbox-diagnosis.js";
import { describeCountDrop, detectCountDrop, parseTestCount } from "../core/test-count.js";
import { readVerifyBaseline, saveVerifyBaseline } from "../store/verify-baseline.js";

// 合成结果的构造器下沉到 core（`core/report-result.ts`）：core/store 也要用它们，
// 但两层都不许反向依赖 run。这里保留再导出，既有调用点无需改动。
export { skipResult, syntheticFailure } from "../core/report-result.js";

export async function pool<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
	const out: R[] = new Array(items.length);
	let idx = 0;
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (true) {
			const i = idx++;
			if (i >= items.length) return;
			out[i] = await fn(items[i], i);
		}
	});
	await Promise.all(workers);
	return out;
}

function canonicalReport(text: string): string {
	const parsed = parseAgentReport(text);
	return typeof parsed?.report === "string" ? parsed.report : text;
}

function reportSource(result: RunResult) {
	const stored = readReportArtifact(result);
	const registered = result.integrity?.artifacts.find((artifact) => artifact.kind === "report");
	const restored = registered || stored === undefined ? stored : canonicalReport(stored);
	const received =
		typeof result.structured?.report === "string"
			? result.structured.report
			: result.lastMessage
				? canonicalReport(result.lastMessage)
				: undefined;
	// report.md is the host's canonical body; structured may be a legacy stdout preview.
	const body = (registered ? stored : undefined) ?? received ?? restored ?? "";
	const reference =
		restored !== undefined && restored === body
			? (registered?.path ?? resolve(result.runDir, result.reportRef || "last.md"))
			: undefined;
	return { body, reference, mismatch: restored !== undefined && received !== undefined && restored !== received };
}

/** A fresh presentation receipt; never mutate the runner's persisted evidence. */
export function createReportEnvelope(r: RunResult): ReportEnvelope {
	const source = reportSource(r);
	const persisted = r.integrity;
	const artifacts = (persisted?.artifacts ?? [])
		.filter((artifact) => readVerifiedArtifact(r.runDir, artifact) !== undefined)
		.map((artifact) => ({ ...artifact }));
	const complete =
		!!persisted?.complete &&
		!persisted.partial &&
		!source.mismatch &&
		!!source.reference &&
		!!artifacts.find((artifact) => artifact.kind === "report" && artifact.complete) &&
		["completed", "awaiting"].includes(r.status) &&
		r.exitCode === 0 &&
		r.structured?.status !== "partial" &&
		persisted.reportChars === [...source.body].length;
	const truncatedFields = (persisted?.truncatedFields ?? []).filter((field) => !field.startsWith("presentation."));
	if (r.truncated && !truncatedFields.includes("diagnostics.events")) truncatedFields.push("diagnostics.events");
	return {
		schemaVersion: 1,
		status: r.status,
		summary: r.structured?.summary ?? persisted?.summary ?? r.error ?? `${r.name}: ${r.status}`,
		reportChars: [...source.body].length,
		artifacts,
		truncatedFields,
		partial: !complete,
		complete,
	};
}

function renderHeader(result: RunResult, envelope: ReportEnvelope): string {
	// 效率线索：Pi 靠它判断这次派发值不值。只有耗时看不出「模型慢」还是「在重复重读上下文」，
	// 所以把缓存占比一起打出来（实测一次 5.6min / 9 次工具 / 1.66M 输入，95% 命中）。
	const cachedRatio = result.usage.input > 0 ? Math.round((result.usage.cached / result.usage.input) * 100) : 0;
	const usage =
		result.agent === "qoder"
			? `qoder ${(result.credits ?? 0).toFixed(2)} credits ↓${result.usage.output}`
			: `${result.agent ?? "codex"} ↑${Math.round(result.usage.input / 1000)}k(cached ${Math.round(result.usage.cached / 1000)}k ${cachedRatio}%) ↓${result.usage.output}`;
	return [
		`[${result.name}] ${result.status === "completed" ? "✓" : "✗"} ${result.status} · ${(result.durationMs / 1000).toFixed(1)}s`,
		usage,
		result.threadId ? `thread ${result.threadId.slice(0, 8)}` : "",
		result.runDir ? `run ${result.runDir}` : "",
		`摘要：${envelope.summary}`,
		result.structured?.status && result.structured.status !== result.status ? `模型自报：${result.structured.status}` : "",
	]
		.filter(Boolean)
		.join(" · ");
}

/**
 * 只读探针任务（纯回复/只读检查）没有命令与证据，"报告完整性"对它没有意义：
 * 它会稳定触发"已保存收到的部分"这条告警，而用户看到的只是一行 OK —— 噪声大于信息。
 * 判据刻意窄：只读 + 零改动 + 零命令 + completed；真实任务（改文件/跑验收）仍然照常告警。
 */
function isReadOnlyProbe(result: RunResult, envelope: ReportEnvelope): boolean {
	const commands = result.commands?.length ?? result.structured?.commands?.length ?? 0;
	// 用**实际改动**判"只读探针"：散文答复没有 structured.changedFiles，
	// 用它判会把"改了文件但不自报"的任务误判成探针，从而静默压掉 partial 告警（B4 评审 R4）。
	const changed = (result.validation?.actualFiles?.length ?? 0) || (result.structured?.changedFiles?.length ?? 0);
	return result.status === "completed" && commands === 0 && changed === 0 && Boolean(envelope.summary?.trim());
}

/**
 * 把"模型不被账号支持"翻译成人能动手的一步。
 *
 * 现场（2026-12-14）：codex CLI 自己的 `config.toml` 默认模型是 `gpt-6.3-astra`，
 * 而用户的 ChatGPT 账号不支持它 → 上游拒绝、我们没传 `-m` 就无从纠正。
 * 这不是编排不稳定，但"只报英文原文"等于把排查成本全丢给用户。
 */
function modelRejectionHint(error: string | undefined): string {
	if (!error) return "";
	const model = error.match(/'([^']+)' model is not supported/u)?.[1];
	if (!model) return "";
	return `→ 这是**上游账号与模型不匹配**，不是派发失败：\`${model}\` 来自 codex CLI 自己的默认配置。\n  两步修：① \`/agent model\` 显式给 codex 指一个账号支持的模型；或 ② 改 \`~/.codex/config.toml\` 的 \`model\`。`;
}

function reportWarnings(result: RunResult, envelope: ReportEnvelope, source: ReturnType<typeof reportSource>): string[] {
	const probe = isReadOnlyProbe(result, envelope);
	// 被预检跳过**且什么都没产出**的结果：它的全部信息就是那一句 error。
	// 这时再报"已保存收到的部分 / 完整性未知 / 产物缺失"是三条纯噪音（2026-12-14 闸门拒绝时实测）。
	// 判据刻意窄：skipped 但带正文的情况（历史回填/测试夹具）仍然照常告警——不许借这条静默压掉真问题。
	// "什么都没产出"看的是**产出**，不是 summary：summary 在 skipped 时会被 error 填充
	// （`摘要：上一个 run 的计划还没批准`），拿它当"有内容"就永远压不掉噪音。
	// 历史回填/测试夹具会把正文塞进 `structured.report`，那种情况必须照常告警（既有用例在断言这条）。
	const hasContent = Boolean(result.structured?.report?.trim() || result.lastMessage?.trim() || (result.commands?.length ?? 0) > 0);
	// "一个 token 都没花"= 上游在开跑前就拒了（模型不匹配、鉴权失败、额度耗尽…），
	// 这种失败的全部信息就是那句原文，再谈"报告完整性"是三条纯噪音（2026-12-14 实测）。
	const zeroUsage = (result.usage?.input ?? 0) === 0 && (result.usage?.output ?? 0) === 0;
	const nothingRan = (result.status === "skipped" || (result.status === "failed" && zeroUsage)) && !hasContent;
	if (nothingRan)
		return [result.error ? `⚠ ${result.error}` : "⚠ 本次派发未执行（被预检跳过）。", modelRejectionHint(result.error)].filter(Boolean);
	return [
		result.error ? `⚠ ${result.error}` : "",
		result.bridgeError ? `⚠ ${result.bridgeError}` : "",
		envelope.truncatedFields.includes("diagnostics.events") ? "⚠ diagnostics.events：诊断事件已截断，正文完整性单独判断。" : "",
		!probe && envelope.partial ? "⚠ 已保存收到的部分，不能证明最终报告完整。" : "",
		!probe && !result.integrity ? "⚠ 历史记录缺少完整性回执，完整性未知。" : "",
		!source.reference ? "⚠ 报告产物缺失或核验失败，无法提供可恢复引用。" : "",
		source.mismatch ? `⚠ 报告正文与磁盘副本不一致；${source.reference ? "使用已核验的权威正文" : "保留收到的正文"}。` : "",
	].filter(Boolean);
}

function renderEvidence(result: RunResult, envelope: ReportEnvelope, budget: number): string {
	// worktree 会被 prune 掉；报一个不存在的目录等于告诉人"改动丢了"（实测因此白跑一轮）。
	const worktreeExists = Boolean(result.worktree && existsSync(result.worktree));
	// 用例数塌陷：失败数看不出"有 69 个用例根本没跑"（模块导入失败不报错，只是总数变少）。
	const countText = [result.structured?.tests ?? "", ...(result.messages ?? []), result.lastMessage ?? ""].join("\n");
	const currentCount = parseTestCount(countText);
	const verifyCommand = result.commands.find((entry) => /test|pytest|unittest|vitest|jest|mocha/i.test(entry.command))?.command;
	let countDropHint = "";
	if (currentCount) {
		const baseline = result.runDir ? readVerifyBaseline(process.cwd()) : undefined;
		// 命令变了就不比（换测试目标不是塌陷），避免"我这次只跑一个文件"被误报。
		if (!baseline || !baseline.command || baseline.command === verifyCommand) {
			const drop = detectCountDrop(baseline?.count, currentCount);
			if (drop) countDropHint = describeCountDrop(drop);
			if (result.runDir)
				saveVerifyBaseline(process.cwd(), {
					count: currentCount,
					at: Date.now(),
					...(verifyCommand ? { command: verifyCommand } : {}),
				});
		}
	}
	// 展示用的改动清单：实际改动优先（git diff），agent 自报只作补充（B4 评审 R4）。
	const changedPaths = [
		...new Set([...(result.validation?.actualFiles ?? []), ...(result.structured?.changedFiles ?? []).map((file) => file.path)]),
	].filter(Boolean);
	// 沙箱拒网会成片报"Operation not permitted"，看着像 25 个回归——先给一句可操作提示。
	const sandboxHint = sandboxNetworkHint(
		[...(result.messages ?? []), result.lastMessage ?? "", String((result as { error?: string }).error ?? "")].join("\n"),
	);
	const evidence = [
		result.structured?.tests ? `验证：${result.structured.tests}` : "",
		changedPaths.length ? `改动：${changedPaths.slice(0, 20).join(", ")}` : "",
		// 只报磁盘上真实存在的路径：worktree 会被 prune、patch 可能没生成，
		// 报一个不存在的路径会让人以为"改动丢了"（实测因此白跑一轮）。
		worktreeExists ? `worktree ${result.worktree}${result.baselineCommit ? ` @ ${result.baselineCommit.slice(0, 7)}` : ""}` : "",
		result.patchPath && existsSync(result.patchPath) ? `patch ${result.patchPath}` : "",
		// 没用 worktree 时改动直接落在主工作区，必须说出来，否则回执看起来像"没有产物"。
		// 路径不存在时按"没有 worktree"处理：回执必须能回答"改动到底在哪"。
		!worktreeExists && changedPaths.length > 0 ? "改动直接落在主工作区（本轮未使用 worktree）" : "",
		result.patchStat ?? "",
		sandboxHint ?? "",
		countDropHint,
	]
		.filter(Boolean)
		.join("\n");
	const commands = envelope.artifacts.find((artifact) => artifact.kind === "commands");
	const commandNotice = result.commands.length
		? `命令 ${result.commands.length} 条：${commands ? commands.path : "命令明细产物缺失；未内联"}`
		: "";
	if (result.commands.length) envelope.truncatedFields.push("presentation.commands");
	const preview = clip(evidence, budget);
	if (preview !== evidence) envelope.truncatedFields.push("presentation.evidence");
	return [
		preview,
		commandNotice,
		result.structured?.blocker ? `阻断：${result.structured.blocker}` : "",
		result.structured?.nextStep ? `下一步：${result.structured.nextStep}` : "",
	]
		.filter(Boolean)
		.join("\n");
}

function reportSectionIndex(body: string): string {
	const lines = body.split("\n");
	const sections: { title: string; offset: number; line: number }[] = [];
	let offset = 0;
	for (let index = 0; index < lines.length; index++) {
		const heading = lines[index].match(/^#{1,6}\s+(.+?)\s*#*$/);
		if (heading) sections.push({ title: heading[1], offset, line: index + 1 });
		offset += lines[index].length + 1;
	}
	if (!sections.length) sections.push({ title: "报告正文", offset: 0, line: 1 });
	return `章节索引（字符偏移 / 行号）：\n${sections.map((section) => `- ${section.title}: ${section.offset} / ${section.line}`).join("\n")}`;
}

/** Render whole reports or verified artifacts, with one envelope per input. */
export function renderReports(results: RunResult[], options: ReportRenderOptions = {}): ReportRenderResult {
	const maximum = options.maxInlineReportChars ?? MAX_INLINE_REPORT_CHARS;
	const minimum = options.minReportChars ?? Math.min(MIN_REPORT_CHARS, maximum);
	const auxiliaryBudget = options.maxOutputChars ?? OUTPUT_CHARS;
	if (!Number.isSafeInteger(maximum) || !Number.isSafeInteger(minimum) || minimum <= 0 || maximum < minimum)
		throw new RangeError("Report budgets must be positive safe integers with minReportChars <= maxInlineReportChars");
	const sources = results.map(reportSource);
	const envelopes = results.map(createReportEnvelope);
	const weights = sources.map((source) => weightOf(source.body));
	const reservations = weights.map((weight) => Math.min(weight, minimum));
	let reserved = reservations.reduce((total, weight) => total + weight, 0);
	const canGuarantee = reserved <= maximum;
	let remaining = maximum;
	const sections = results.map((result, index) => {
		const source = sources[index],
			envelope = envelopes[index];
		reserved -= reservations[index];
		const available = remaining - (canGuarantee ? reserved : 0);
		const artifactMode =
			((results.length === 1 && source.body.length > OUTPUT_CHARS) || weights[index] > available) && !!source.reference;
		let body = source.body || "(报告缺失或无最终答复)";
		if (artifactMode) {
			envelope.truncatedFields.push("presentation.report");
			body = [reportSectionIndex(source.body), `完整正文：${source.reference}`, "需要细节就 read 这一段，别整篇贴回来。"].join("\n");
		} else {
			remaining -= weights[index];
		}
		const warnings = reportWarnings(result, envelope, source);
		if (!artifactMode && weights[index] > available) warnings.push("⚠ 无可核验副本，保留收到的正文并超出展示预算。");
		const evidence = renderEvidence(result, envelope, Math.max(0, Math.floor(auxiliaryBudget / Math.max(1, results.length))));
		return [renderHeader(result, envelope), ...warnings, "---", body, evidence].filter(Boolean).join("\n");
	});
	return { text: sections.join("\n\n"), envelopes };
}

export function fmtResult(r: RunResult, maxChars = OUTPUT_CHARS, options?: ReportRenderOptions): string {
	return renderReports([r], { ...options, maxOutputChars: maxChars }).text;
}

export const summarize = (results: RunResult[], options?: ReportRenderOptions): string => renderReports(results, options).text;
