/**
 * `submit_report` 工具的入参契约 —— 把"报告形状"从提示词搬到**函数调用**。
 *
 * 为什么需要它（ISSUES 2026-12-10）：qoder 系（DeepSeek-V4-Pro / GLM-5.4）经常不守报告 JSON，
 * 我们只能靠提示词 + 返工，一次失误就是一轮返工或整轮重派。codex 有 `--output-schema`
 * （provider 侧强制），qoder 没有。让 agent 通过一个 **MCP 工具**提交报告，schema 就由函数调用强制：
 * 字段缺了/枚举不对，它压根调不出来。
 *
 * 边界：这里只做"入参 → 合法报告"的校验与归一（纯函数，可测）；传输/落盘在
 * `bridge/report-mcp.ts`，装配在 sdk-qoder 的 mcpServers。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RESULT_SCHEMA, validateReportSchema } from "./report.js";
import type { AgentReport } from "./types.js";

export const REPORT_TOOL_NAME = "submit_report";

/** MCP `tools/list` 里暴露的定义：inputSchema 直接复用报告 schema（单一事实来源）。 */
export function reportToolDefinition() {
	return {
		name: REPORT_TOOL_NAME,
		description: "提交本轮任务的最终报告。这是唯一被接受的答复通道：字段必须齐全，status 只能是 completed/partial/blocked。",
		inputSchema: RESULT_SCHEMA,
	};
}

export type ReportToolResult = { ok: true; report: AgentReport } | { ok: false; errors: string[] };

/**
 * 校验工具入参。校验失败时**回显具体字段**，让模型在下一轮能自己改对——
 * 只说"格式不对"会让它整段重写（实测两次返工都是这么来的）。
 */
export function acceptReportPayload(payload: unknown): ReportToolResult {
	// validateReportSchema 返回的是**错误文案或 undefined**（不是 Result 对象）：
	// 早先按 Result 写会静默放过非法入参——这里按真实签名判断。
	const issue = validateReportSchema(payload);
	if (issue) {
		// 校验器只给路径（例如 `report.status`），模型看了还得猜为什么。
		// 这里补两条它一看就能改的提示：缺哪些字段、枚举收哪些值。
		const record = (payload ?? {}) as Record<string, unknown>;
		const required = (RESULT_SCHEMA as { required?: string[] }).required ?? [];
		const missing = required.filter((key) => !(key in record));
		const hints: string[] = [];
		if (missing.length) hints.push(`缺少字段：${missing.join(", ")}`);
		const status = record.status;
		if (status !== undefined && !["completed", "partial", "blocked"].includes(String(status)))
			hints.push(`status 只能是 completed|partial|blocked（收到 ${JSON.stringify(status)}）`);
		return { ok: false, errors: [...hints, issue] };
	}
	return { ok: true, report: payload as AgentReport };
}

/**
 * 读 MCP 已经提交的报告（`<runDir>/report.json`）。
 *
 * 两个调用方都靠它：结算时优先把它当 `structured`（比散文解析可靠），
 * 以及"已经提交过就别再返工"（一次成功提交等于终态，正文只是附带说明）。
 * 读失败/不合法一律返回 undefined——调用方按"没提交"处理，回落路径不变。
 */
export function readSubmittedReport(runDir: string): AgentReport | undefined {
	try {
		const verdict = acceptReportPayload(JSON.parse(readFileSync(join(runDir, "report.json"), "utf8")));
		return verdict.ok ? verdict.report : undefined;
	} catch {
		return undefined;
	}
}
