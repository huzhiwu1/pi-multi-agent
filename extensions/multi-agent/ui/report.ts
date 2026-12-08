import type { AgentReport, ReportFile, ReportEnvelope, ReportRenderOptions, ReportRenderResult, RunResult, Status } from "../core/types.js";
import { MAX_INLINE_REPORT_CHARS, MIN_REPORT_CHARS, OUTPUT_CHARS } from "../core/config.js";
import { clip, weightOf } from "../core/shell.js";
import { readReportArtifact, readVerifiedArtifact } from "../store/runs.js";
import { resolve } from "node:path";

// ─────────────────────────────────────────────────────────── 结构化回传（agent → Pi 的契约）

/**
 * 为什么要有：多 agent 协作最贵的失败不是"agent 答错"，而是**回传格式飘**——
 * Pi 拿到一段散文，要么再花一次请求追问，要么只好自己重新验证一遍。
 * 所以让外部 agent 交一份**有 schema 的最终答复**：codex 用 `--output-schema` 强约束，
 * qoder 没有这个选项就走同一份 JSON 的解析兜底。解析失败永远退回原始文本，绝不让 run 挂掉。
 */
/**
 * v2 索引同时供 CLI 强约束、编排重报判定和回执消费。
 * 强约束检查原始答复，因为归一化会抹掉错误字段类型。
 * 宽容入口用于历史 run 和重报耗尽时，展示仍然可信的字段。
 */
const textField = { type: "string" };
const integerOrNull = { type: ["integer", "null"] };
const lineRange = { type: ["array", "null"], items: { type: "integer" }, minItems: 2, maxItems: 2 };
const indexObject = (properties: Record<string, object>) => ({
	type: "object", additionalProperties: false, required: Object.keys(properties), properties,
});

export const RESULT_SCHEMA = {
	type: "object",
	additionalProperties: false,
	// 严格模式要求每层对象列全 required。省略可空字段也会导致 Codex 请求被拒绝。
	required: ["status", "summary", "report", "changedFiles", "tests", "blocker", "nextStep", "firstError", "evidence", "commands"],
	properties: {
		status: {
			type: "string",
			enum: ["completed", "partial", "blocked"],
			description: "completed=验收全过；partial=做了一部分；blocked=做不下去",
		},
		summary: { type: "string", description: "1~3 句结论（Pi 先看这个）" },
		report: { type: "string", description: "完整报告，按 brief 第 7 节的四段格式" },
		changedFiles: { type: "array", items: indexObject({ path: textField, summary: textField, lines: lineRange }) },
		tests: { type: "string", description: "验证命令 + 关键输出/退出码；没跑就写空串" },
		blocker: { type: "string", description: "需要 Pi 决定的事；没有就空串" },
		nextStep: { type: "string", description: "建议的下一步；没有就空串" },
		firstError: { anyOf: [indexObject({ path: textField, line: integerOrNull, text: textField }), { type: "null" }] },
		evidence: { type: "array", maxItems: 5, items: indexObject({ path: textField, lines: lineRange, note: textField }) },
		commands: { type: "array", maxItems: 10, items: indexObject({ cmd: textField, exit: integerOrNull }) },
	},
};

/** 契约字段的类型收敛：模型偶尔用别的类型回同一个 key（qoder 实测会回 `"tests": []`），
 * 下游是 `tests.replace()` / `changedFiles.join()`，类型一飘就抛 TypeError，
 * 把一次**已经成功的派发**整条打掉（报告不显示、台账不落盘）。这里收敛，不做严格拒绝。 */
function toText(v: unknown): string | undefined {
	if (typeof v === "string") return v;
	if (v === undefined || v === null) return undefined;
	if (Array.isArray(v)) return v.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join("\n");
	return JSON.stringify(v);
}

function toFileList(value: unknown): ReportFile[] | undefined {
	if (typeof value === "string") return [{ path: value, summary: "" }];
	if (!Array.isArray(value)) return undefined;
	return value.flatMap((file) => {
		if (typeof file === "string") return [{ path: file, summary: "" }];
		if (!file || typeof file.path !== "string") return [];
		const entry: ReportFile = { path: file.path, summary: typeof file.summary === "string" ? file.summary : "" };
		if (file.lines === null || (Array.isArray(file.lines) && file.lines.length === 2 && file.lines.every(Number.isInteger)))
			entry.lines = file.lines;
		return [entry];
	});
}

type ReportSchema = {
	type?: string | string[];
	enum?: string[];
	anyOf?: ReportSchema[];
	minItems?: number;
	maxItems?: number;
	items?: ReportSchema;
	required?: string[];
	properties?: Record<string, ReportSchema>;
};

function schemaIssue(value: unknown, schema: ReportSchema, path: string): string | undefined {
	if (schema.anyOf) return schema.anyOf.every((choice) => schemaIssue(value, choice, path)) ? path : undefined;
	const types = Array.isArray(schema.type) ? schema.type : [schema.type];
	if (value === null) return types.includes("null") ? undefined : path;
	if (Array.isArray(value)) {
		if (!types.includes("array") || value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? Infinity)) return path;
		for (const [index, item] of value.entries()) {
			const issue = schemaIssue(item, schema.items!, `${path}[${index}]`);
			if (issue) return issue;
		}
		return undefined;
	}
	if (typeof value === "object" && types.includes("object")) {
		const fields = value as Record<string, unknown>;
		for (const key of new Set([...schema.required ?? [], ...Object.keys(fields)])) {
			const field = schema.properties?.[key];
			const issue = field && Object.hasOwn(fields, key) ? schemaIssue(fields[key], field, `${path}.${key}`) : `${path}.${key}`;
			if (issue) return issue;
		}
		return undefined;
	}
	if (types.includes("integer") && Number.isInteger(value)) return undefined;
	return types.includes(typeof value) && (!schema.enum || schema.enum.includes(value as string)) ? undefined : path;
}

export function validateReportSchema(value: unknown): string | undefined {
	return schemaIssue(value, RESULT_SCHEMA, "report");
}

function isLegacyReport(value: unknown): boolean {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const fields = value as Record<string, unknown>;
	const strings = ["summary", "report", "tests", "blocker", "nextStep"];
	return Object.keys(fields).length === strings.length + 2 &&
		RESULT_SCHEMA.properties.status.enum.includes(fields.status as string) &&
		strings.every((key) => typeof fields[key] === "string") &&
		Array.isArray(fields.changedFiles) && fields.changedFiles.every((path) => typeof path === "string");
}

export function reportContractViolations(text: string, acceptLegacy = false): string[] {
	try {
		const report = JSON.parse(text);
		// Older transports can still emit a complete v1 report even after the CLI schema advances.
		// Partial v1 objects must enter repair, or missing fields would be silently accepted.
		if (acceptLegacy && isLegacyReport(report)) return [];
		const issue = validateReportSchema(report);
		return issue ? [`字段不符合 schema v2：${issue}`] : validateReportRules(report);
	} catch {
		return ["最终答复须为一个合法 JSON 对象"];
	}
}

export function validateReportRules(report: AgentReport): string[] {
	const violations: string[] = [];
	if (report.status !== "completed" && report.firstError == null) violations.push("未完成的报告必须填写 firstError");
	const failed = report.status !== "completed" || report.firstError ||
		report.commands?.some((command) => command?.exit != null && command.exit !== 0) ||
		/^(?:\s*(?:[\w.]*Error:|FAIL(?:ED)?\b)|.*\bexit(?: code)?\s*[:=]?\s*-?[1-9]\d*\b)/mi.test(`${report.tests ?? ""}\n${report.report ?? ""}`);
	if (failed && !report.evidence?.length) violations.push("失败报告必须提供 evidence");
	const lines = (report.report ?? "").split(/\r?\n/);
	if (lines.length > 400) violations.push("report 超过 400 行");
	let consecutiveLines = 0;
	for (const line of lines) {
		consecutiveLines = line.trim() ? consecutiveLines + 1 : 0;
		if (consecutiveLines > 200) {
			violations.push("report 含超过 200 行连续文本");
			break;
		}
	}
	return violations;
}

// 历史回执必须可读。这里修复表示形式，原始 JSON 的严格判定在 reportContractViolations 中完成。
export function parseAgentReport(text: string): AgentReport | undefined {
	const t = typeof text === "string" ? text.trim() : "";
	if (!t) return undefined;
	const start = t.indexOf("{");
	const end = t.lastIndexOf("}");
	if (start < 0 || end <= start) return undefined;
	try {
		const o = JSON.parse(t.slice(start, end + 1));
		if (!o || typeof o !== "object" || Array.isArray(o)) return undefined;
		if (typeof o.summary !== "string" && typeof o.report !== "string") return undefined;
		const out: Record<string, unknown> = { ...o };
		for (const key of ["summary", "report", "tests", "blocker", "nextStep"]) {
			const text = toText(out[key]);
			if (text === undefined) delete out[key];
			else if (out[key] !== text) out[key] = text;
		}
		if (out.changedFiles !== undefined) {
			const files = toFileList(out.changedFiles);
			if (files) out.changedFiles = files;
			else delete out.changedFiles;
		}
		for (const key of ["firstError", "evidence", "commands"] as const) {
			if (schemaIssue(out[key], RESULT_SCHEMA.properties[key], key)) delete out[key];
		}
		return out as AgentReport;
	} catch {
		return undefined;
	}
}
export function skipResult(name: string, error: string): RunResult {
	return {
		id: "n/a",
		name,
		status: "skipped" as Status,
		exitCode: null,
		durationMs: 0,
		usage: { input: 0, cached: 0, output: 0, reasoning: 0 },
		commands: [],
		messages: [],
		lastMessage: "",
		error,
		runDir: "",
		truncated: false,
	};
}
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

function reportWarnings(result: RunResult, envelope: ReportEnvelope, source: ReturnType<typeof reportSource>): string[] {
	return [
		result.error ? `⚠ ${result.error}` : "",
		result.bridgeError ? `⚠ ${result.bridgeError}` : "",
		envelope.truncatedFields.includes("diagnostics.events") ? "⚠ diagnostics.events：诊断事件已截断，正文完整性单独判断。" : "",
		envelope.partial ? "⚠ 已保存收到的部分，不能证明最终报告完整。" : "",
		!result.integrity ? "⚠ 历史记录缺少完整性回执，完整性未知。" : "",
		!source.reference ? "⚠ 报告产物缺失或核验失败，无法提供可恢复引用。" : "",
		source.mismatch ? `⚠ 报告正文与磁盘副本不一致；${source.reference ? "使用已核验的权威正文" : "保留收到的正文"}。` : "",
	].filter(Boolean);
}

function renderEvidence(result: RunResult, envelope: ReportEnvelope, budget: number): string {
	const evidence = [
		result.structured?.tests ? `验证：${result.structured.tests}` : "",
		result.structured?.changedFiles?.length ? `改动：${result.structured.changedFiles.map((file) => typeof file === "string" ? file : file.path).join(", ")}` : "",
		result.worktree ? `worktree ${result.worktree}` : "",
		result.patchPath ? `patch ${result.patchPath}` : "",
		result.patchStat ?? "",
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
		const artifactMode = ((results.length === 1 && source.body.length > OUTPUT_CHARS) || weights[index] > available) && !!source.reference;
		let body = source.body || "(报告缺失或无最终答复)";
		if (artifactMode) {
			envelope.truncatedFields.push("presentation.report");
			body = [
				reportSectionIndex(source.body),
				`完整正文：${source.reference}`,
				"需要细节就 read 这一段，别整篇贴回来。",
			].join("\n");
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
