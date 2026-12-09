import { basename, resolve } from "node:path";
import { OUTPUT_CHARS } from "../core/config.js";
import { weightOf } from "../core/shell.js";
import type { RunResult } from "../core/types.js";
import { summarizeSteeringReceipt } from "../run/session.js";
import { buildReceipt, readReceipt } from "../store/receipt.js";
import { readReportArtifact } from "../store/runs.js";
import type { Questions } from "./questions.js";
import { createReportEnvelope, renderReports } from "./report.js";

export type ReceiptDetail = "brief" | "full";
const BRIEF_RECEIPT_CHARACTERS = 1_000;

function shorten(text: string, limit: number): string {
	if (limit <= 0) return "";
	const line = text.trim().replace(/\s+/g, " ");
	return line.length <= limit ? line : `${line.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

function briefReceipt(result: RunResult, notice: string): string {
	const path = result.runDir ? resolve(result.runDir, "receipt.json") : "receipt.json（未生成）";
	const persisted = result.runDir ? readReceipt(result.runDir) : undefined;
	const receipt = persisted ?? buildReceipt(result.id, result);
	const reason =
		result.status === "completed"
			? ""
			: result.error ||
				result.bridgeError ||
				(result.status === "awaiting" ? "" : result.structured?.blocker) ||
				receipt?.reason ||
				"";
	const next =
		result.status === "awaiting" && result.questionId
			? `/codex-answer ${result.questionId} <answer>`
			: result.structured?.nextStep || receipt?.next || "无需后续操作";
	const log = result.runDir ? `/codex-log ${basename(result.runDir)}` : "/codex-log";
	const repairs = result.reportRepairs ?? receipt?.reportRepairs;
	const injection = result.injected ?? receipt?.injected;
	const steering = receipt?.steering?.length ? summarizeSteeringReceipt(receipt.steering) : undefined;
	// Keep status, receipt location, and any failure reason available without opening the full log.
	const required = [
		`状态：${result.status}`,
		`回执：${path}${result.status === "awaiting" ? "（待终态写入）" : ""}`,
		// 子 agent 的问题是**给人的**：主 agent 只能代答"自己有据可依"的部分，
		// 拿不准就必须原样转达，否则等于替用户做了决定。
		result.status === "awaiting" && "需要你回答：主 agent 不得代答不确定的问题，按下面的 /codex-answer 原样回答即可",
		notice,
		(result.loginSkipped === true || receipt?.loginSkipped === true) && "⚠ 未登录，能力受限（/agent-setup 可修复）",
		steering &&
			shorten(
				`插话：${steering.applied} 次生效 / ${steering.dropped} 次丢弃${steering.reasons.length ? `（${steering.reasons.join("；")}）` : ""}`,
				160,
			),
		reason && `原因：${reason}`,
		repairs?.attempts && shorten(`重报：${repairs.attempts} 次${repairs.lastError ? `（${repairs.lastError}）` : ""}`, 160),
		injection &&
			`注入：prompt=${injection.prompt} system=${injection.system ? "on" : "off"} skills=${Number(injection.skills)} mcp=${Number(injection.mcp)}`,
	]
		.filter(Boolean)
		.join("\n");
	const logLine = `日志全文：${log}`;
	// The character budget applies only to the next step and conclusion.
	const available = BRIEF_RECEIPT_CHARACTERS - required.length - logLine.length - 2;
	// Spend the remaining space on the next action before the conclusion so the caller can continue.
	const nextLine = shorten(`下一步：${next}`, available);
	const summary = result.structured?.summary || result.integrity?.summary || result.name;
	const conclusion = shorten(`结论：${summary}`, available - nextLine.length - 1);
	return [required, nextLine, conclusion, logLine].filter(Boolean).join("\n");
}

/** Preserve renderer output; any additional recovery references must be verified. */
function withReportPointers(text: string, budget: number, results: RunResult[]): string {
	if (weightOf(text) <= budget) return text;
	const references = results.flatMap((result) => {
		if (readReportArtifact(result) === undefined) return [];
		const reference =
			result.integrity?.artifacts.find((artifact) => artifact.kind === "report")?.path ??
			resolve(result.runDir, result.reportRef || "last.md");
		return text.includes(reference) ? [] : [reference];
	});
	return references.length ? `${text}\n[已核验报告产物] ${references.join(" · ")}` : text;
}

/** Brief mode budgets each result independently so a batch can retain every receipt path. */
export function renderDelegateReceipts(
	results: RunResult[],
	options: {
		detail?: ReceiptDetail;
		maxOutputChars?: number;
		guardNote?: string;
		questions?: Pick<Questions, "claimNotifications" | "renderNotification">;
		footer?: string;
	} = {},
): ReturnType<typeof renderReports> {
	if (options.detail === "full") {
		const budget = options.maxOutputChars ?? OUTPUT_CHARS;
		const rendered = renderReports(results, { maxOutputChars: budget });
		const text = [options.guardNote, options.questions?.claimNotifications(results), rendered.text, options.footer]
			.filter(Boolean)
			.join("\n");
		return { ...rendered, text: withReportPointers(text, Math.max(budget, 500) * (results.length + 1), results) };
	}
	const envelopes = results.map(createReportEnvelope);
	const text = results
		.map((result) =>
			options.questions
				? options.questions.renderNotification(result, (notice) => briefReceipt(result, notice))
				: briefReceipt(result, ""),
		)
		.join("\n\n");
	return { text, envelopes };
}
