/**
 * CLI 强约束、重报和历史回执共用一份报告契约。
 * 契约层只检查和归一化输入，渲染与报告产物读取由调用方负责。
 * 这让编排可在选择展示方式之前判断是否需要重报。
 */
import type { AgentReport, ReportFile } from "./types.js";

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
	type: "object",
	additionalProperties: false,
	required: Object.keys(properties),
	properties,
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

// Codex 严格输出用 null 表示没有行号。本地报告来自不同传输，也接受省略该定位字段。
const changedFilesSchema = RESULT_SCHEMA.properties.changedFiles;
const localReportSchema = {
	...RESULT_SCHEMA,
	properties: {
		...RESULT_SCHEMA.properties,
		changedFiles: { ...changedFilesSchema, items: { ...changedFilesSchema.items, required: ["path", "summary"] } },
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
		for (const key of new Set([...(schema.required ?? []), ...Object.keys(fields)])) {
			// 必须用自有属性判断：`schema.properties["constructor"]` 会拿到 Object 构造函数，
			// 于是一个叫 constructor/toString 的字段就能绕过 additionalProperties:false。
			const field = schema.properties && Object.hasOwn(schema.properties, key) ? schema.properties[key] : undefined;
			const issue = field && Object.hasOwn(fields, key) ? schemaIssue(fields[key], field, `${path}.${key}`) : `${path}.${key}`;
			if (issue) return issue;
		}
		return undefined;
	}
	if (types.includes("integer") && Number.isInteger(value)) return undefined;
	return types.includes(typeof value) && (!schema.enum || schema.enum.includes(value as string)) ? undefined : path;
}

/**
 * 只补"没有证据含量的可选字段"，然后交给 schema 校验：
 * blocker / nextStep / firstError 缺省即"没有"，与写成空串语义完全等价。
 *
 * 为什么要做：brief 一直说这两个字段可选，而 schema v2 把它们列进 required，
 * 于是"任务已完成、只是没写 blocker"也会被判违约并白跑一轮修复（实测两个 qoder 任务各多花一轮）。
 * 这里只补默认值，**不**修类型、**不**吞真错误：changedFiles / tests / evidence 缺了照样失败。
 */
export function normalizeReportDefaults(value: unknown): unknown {
	if (!value || typeof value !== "object" || Array.isArray(value)) return value;
	const report = { ...(value as Record<string, unknown>) };
	for (const key of ["blocker", "nextStep", "firstError", "tests"]) if (!Object.hasOwn(report, key)) report[key] = "";
	// 证据类数组缺省 = "没有证据"：与写成 [] 等价，不能因为没跑命令就判违约。
	// 实测（par-a）就是这样白跑了一轮修复：报告事实完全正确，只因为没写 commands/evidence。
	for (const key of ["evidence", "commands"]) if (!Object.hasOwn(report, key)) report[key] = [];
	// 模型偶尔换个字段名：qoder 实测回 `changedFilesDetail`（语义就是 changedFiles）。
	// 先按别名接住，否则内容正确也会被判违约、白跑两轮修复。
	if (!Object.hasOwn(report, "changedFiles") && Array.isArray(report.changedFilesDetail)) {
		report.changedFiles = report.changedFilesDetail;
	}
	// 其余未知字段直接剔除：schema v2 是闭集，但"多写一个键"不该让整份报告作废——
	// 校验的目的是拦住缺字段/错类型，不是拦模型的手误。
	const allowed = new Set(Object.keys(RESULT_SCHEMA.properties));
	for (const key of Object.keys(report)) if (!allowed.has(key)) delete report[key];
	return report;
}

export function validateReportSchema(value: unknown): string | undefined {
	return schemaIssue(normalizeReportDefaults(value), localReportSchema, "report");
}

export function reportContractViolations(text: string): string[] {
	try {
		const report = JSON.parse(text);
		const issue = validateReportSchema(report);
		return issue ? [`字段不符合 schema v2：${issue}`] : validateReportRules(normalizeReportDefaults(report) as AgentReport);
	} catch (error) {
		// JSON.parse 失败：codex 有 --output-schema 强制结构化，该判 invalid-json；
		// qoder / prose 模型没有这个机制，退回到散文提取，不为了格式判死。
		if (error instanceof SyntaxError) {
			const fallback = parseAgentReport(text);
			return fallback ? validateReportRules(fallback) : ["最终答复须为一个合法 JSON 对象"];
		}
		throw error;
	}
}

export function validateReportRules(report: AgentReport): string[] {
	const violations: string[] = [];
	// blocked 是"人要做决定"，它需要的是 blocker 文案，不是错误行号——把人工升级判成违约，
	// 会让每个正常的提问都被逼着重报三次。firstError 只在"确实有命令失败"时强制。
	if (report.status === "blocked" && !report.blocker?.trim()) violations.push("blocked 报告必须填写 blocker");
	const failedCommand = report.commands?.some((command) => command?.exit != null && command.exit !== 0) === true;
	if (failedCommand && report.firstError == null) violations.push("有失败命令时必须填写 firstError");
	// 文本启发式只在"没有明确结论"时兜底：completed 且有结构化状态时，正文里出现 FAIL/exit 1
	// 往往是在描述已修好的问题，用文本判失败会把它拉回来重报（实测误伤）。
	// blocked 不参与"失败"判定：它是**合法终态**（agent 在等一个决定），
	// 只要求 blocker 字段（上面已判），要求它给 evidence 会逼它重报三次然后判失败
	// （实测：一条完全合法的 blocked 报告被 report-not-completed 打死）。
	const textSuggestsFailure =
		report.status !== "completed" &&
		report.status !== "blocked" &&
		/^(?:\s*(?:[\w.]*Error:|FAIL(?:ED)?\b)|.*\bexit(?: code)?\s*[:=]?\s*-?[1-9]\d*\b)/im.test(
			`${report.tests ?? ""}\n${report.report ?? ""}`,
		);
	const failed =
		(report.status !== "completed" && report.status !== "blocked") || report.firstError != null || failedCommand || textSuggestsFailure;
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

/**
 * 报告正文的落盘口径（I-089）。
 *
 * 现场：qoder 会把「一句过程话 + 完整 JSON 信封」一起写进最终正文，
 * 例如 `我先核对一下。{"status":"completed","report":"结论…"}`。
 * 直接把原文落进 report.md 的后果是：人读到的正文带 JSON 包装（要手工剥），
 * 而结构化字段又来自同一段文本——同一份报告有两个版本，其中一个永远不可信。
 *
 * 规则：**能解析出信封且信封里有 report 字段，就只落 report 字段**；
 * 其余情况保持原文（散文报告是合法形态，codex/qoder 都可能这么交）。
 */
export function reportProseOf(text: string): { body: string; inlined: boolean } {
	const raw = typeof text === "string" ? text : "";
	const parsed = parseAgentReport(raw);
	const report = typeof parsed?.report === "string" ? parsed.report.trim() : "";
	if (!report) return { body: raw, inlined: false };
	// 只有「正文里真的嵌着一个 JSON 信封」才算 inlined。不能只看"解析出了 report"：
	// 纯散文走同一条解析路径也会给出 report 字段，那种情况 body 本来就等于原文。
	const start = raw.indexOf("{");
	const end = raw.lastIndexOf("}");
	let embeddedEnvelope = false;
	if (start >= 0 && end > start) {
		try {
			const parsedSlice = JSON.parse(raw.slice(start, end + 1)) as { status?: unknown };
			embeddedEnvelope = typeof parsedSlice.status === "string";
		} catch {
			embeddedEnvelope = false;
		}
	}
	// 正文本身就是信封（`{...}` 开头）不算 inlined：那是协议的正常形态。
	const inlined = embeddedEnvelope && !raw.trimStart().startsWith("{");
	return { body: report, inlined };
}

// 历史回执必须可读。这里修复表示形式，原始 JSON 的严格判定在 reportContractViolations 中完成。
export function parseAgentReport(text: string): AgentReport | undefined {
	const t = typeof text === "string" ? text.trim() : "";
	if (!t) return undefined;
	// 整段是 JSON 数组 → 不是报告（`[{"summary":"nested"}]` 曾被误当成报告：
	// 切出里面的 `{...}` 就能过校验，于是外层结构被忽略）。
	if (t.startsWith("[") && t.endsWith("]")) return undefined;
	const start = t.indexOf("{");
	const end = t.lastIndexOf("}");
	// 没有 JSON 外壳但有文本内容 → 按散文提取摘要（qoder/DeepSeek 常输出散文，
	// 不像 codex 有 --output-schema。不判 invalid-json，白花了一轮额度）。
	// null / [] / '{"status":"completed"}' 这类无有效内容的仍然返回 undefined。
	if (start < 0 || end <= start) {
		// 只要"不是纯空数组/空串"就当散文；字符类里的 `[`/`]` 不需要转义（eslint 会拦多余转义）。
		return t.length > 20 && !/^[[\s]*[\]\s]*$/.test(t) ? proseFallback(t) : undefined;
	}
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

function proseFallback(text: string): AgentReport {
	const lines = text.split("\n").filter(Boolean);
	const summary = lines
		.slice(0, 3)
		.map((l) => l.replace(/^#+\s*/, ""))
		.join(" ")
		.slice(0, 200);
	// 散文兜底保留全文（上限与行内展示预算对齐）：截到 4000 会**静默丢内容**——
	// 一条 4029 字的散文报告，回执里就少了最后 29 字，而用户看不出被截过
	// （用例 `full delegate receipt retains the entire report` 抓到的就是这个）。
	const report = text.length > 32_000 ? `${text.slice(0, 32_000)}\n…（散文超过 32000 字符，已截断；完整正文见 report 产物）` : text;
	return {
		status: "completed",
		summary: summary || report.slice(0, 80),
		report,
		changedFiles: [],
		// 「这个 status 是我们合成的，不是它声明的」（B4 去硬 schema 的前提）：
		// 合并门禁靠它区分——散文兜底的 completed 不能自动合并（blocked 的散文也会被写成 completed）。
		provenance: "prose",
	};
}
