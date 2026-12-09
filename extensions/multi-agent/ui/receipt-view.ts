import type { CommandRegistrar } from "./command-router.js";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { OUTPUT_CHARS, RUNS_DIR } from "../core/config.js";
import { weightOf } from "../core/shell.js";
import type { RunResult } from "../core/types.js";
import { summarizeSteeringReceipt } from "../core/steering.js";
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

function briefReceipt(result: RunResult, notice: string, pending: number | undefined): string {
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
			? `/codex answer ${result.questionId} <answer>`
			: result.structured?.nextStep || receipt?.next || "无需后续操作";
	const log = result.runDir ? `/codex log ${basename(result.runDir)}` : "/codex log";
	const repairs = result.reportRepairs ?? receipt?.reportRepairs;
	const injection = result.injected ?? receipt?.injected;
	const steering = receipt?.steering?.length || pending ? summarizeSteeringReceipt(receipt?.steering ?? [], pending) : undefined;
	// Keep status, receipt location, and any failure reason available without opening the full log.
	const required = [
		`状态：${result.status}`,
		`回执：${path}${result.status === "awaiting" ? "（待终态写入）" : ""}`,
		// 子 agent 的问题是分层处理的：**主 agent 先自己查**代码/文档，能定就答；
		// 拿不准再原样转达给用户——不自己拍板，也不把本可自查的问题推给人。
		result.status === "awaiting" && "待回答：先自己查代码/文档能定的就直接 /codex answer；确实定不了的，把问题与卡点原样转达给用户",
		notice,
		(result.loginSkipped === true || receipt?.loginSkipped === true) && "⚠ 未登录，能力受限（/agent setup 可修复）",
		steering &&
			shorten(
				`插话：${steering.applied} 次生效 / ${steering.dropped} 次丢弃${steering.deferred ? ` / ${steering.deferred} 待投递` : ""}${steering.reasons.length ? `（${steering.reasons.join("；")}）` : ""}`,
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
		/** Counts come from the owning session because the receipt is durable history. */
		pendingSteering?: ReadonlyMap<string, number>;
	} = {},
): ReturnType<typeof renderReports> {
	if (options.detail === "full") {
		const budget = options.maxOutputChars ?? OUTPUT_CHARS;
		const rendered = renderReports(results, { maxOutputChars: budget });
		const pending = results.flatMap(({ id }) => {
			const count = options.pendingSteering?.get(id);
			return count ? [`${id} ↳${count} 待投递`] : [];
		});
		const text = [options.guardNote, options.questions?.claimNotifications(results), rendered.text, ...pending, options.footer]
			.filter(Boolean)
			.join("\n");
		return { ...rendered, text: withReportPointers(text, Math.max(budget, 500) * (results.length + 1), results) };
	}
	const envelopes = results.map(createReportEnvelope);
	const text = results
		.map((result) =>
			options.questions
				? options.questions.renderNotification(result, (notice) =>
						briefReceipt(result, notice, options.pendingSteering?.get(result.id)),
					)
				: briefReceipt(result, "", options.pendingSteering?.get(result.id)),
		)
		.join("\n\n");
	return { text, envelopes };
}

/** Open the directory that owns the artifacts linked by receipts. */
export function registerOpenCommand(router: CommandRegistrar) {
	router.addCommand("open", {
		description: "打开某次 codex 运行的产物目录：/codex open [run-id 前缀]（默认最新）",
		handler: async (args, ctx) => {
			const ref = (args ?? "").trim();
			let dir = "";
			try {
				const dirs = (readdirSync(RUNS_DIR, { withFileTypes: true }) as any[])
					.filter((e: any) => e.isDirectory())
					.map((e: any) => e.name)
					.sort()
					.reverse();
				const hit = ref ? dirs.find((d: string) => d.includes(ref)) : dirs[0];
				if (hit) dir = join(RUNS_DIR, hit);
			} catch {
				dir = "";
			}
			if (!dir) return ctx.ui.notify(`没找到 run${ref ? `（${ref}）` : ""}；先 /codex runs 看看`, "warning");
			const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
			try {
				spawnSync(opener, [dir], { stdio: "ignore" });
				ctx.ui.notify(`已打开 ${dir}`, "info");
			} catch {
				ctx.ui.notify(`打开失败；目录是 ${dir}`, "warning");
			}
		},
	});
}
