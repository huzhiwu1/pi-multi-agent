/**
 * Rebuilds the delivery metrics from retained run evidence so the snapshot
 * stays useful across Pi restarts and reflects pruning without a session cache.
 * Diagnostics travel with the metrics because missing evidence changes how the
 * resulting counts can be interpreted.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { RUNS_DIR, agentDir } from "../core/config.js";
import { foldJournal } from "../orchestration/journal.js";
import { readAllJournalRootsSync } from "../orchestration/journal-days.js";
import { readMergeReceipt } from "./merge-receipt.js";

type RecordData = Record<string, any>;
const object = (v: unknown): v is RecordData => !!v && typeof v === "object" && !Array.isArray(v);
const number = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const statuses = [
	"completed",
	"failed",
	"blocked",
	"awaiting",
	"capped",
	"stalled",
	"timeout",
	"orphaned",
	"running",
	"aborted",
	"skipped",
] as const;
type MetricStatus = (typeof statuses)[number];
/**
 * 日志记的是回执词表（done/blocked/…），counts 的键是内部词表（completed/failed/…）。
 * 不在表里的（awaiting/orphaned/capped/timeout/skipped）没有 settled 事实：那些 run 要么还没终结、
 * 要么终结时会被记成对应回执态——日志口径下它们不再单独成桶。
 */
const STATUS_FROM_JOURNAL: Record<string, MetricStatus> = {
	done: "completed",
	blocked: "blocked",
	failed: "failed",
	stalled: "stalled",
	cancelled: "aborted",
};
const emptyTokens = () => ({ input: 0, cached: 0, newInput: 0, output: 0 });
type Tokens = ReturnType<typeof emptyTokens>;
const priceNotice = "未确证：本仓库不做价格换算";
const scopeNotice = "仅统计保留在磁盘的 run；墙钟时间为 worker attempt 耗时之和（并发会重叠），不含排队、Pi 编排/唤醒及验证/集成开销。";

function usage(v: unknown): Tokens | undefined {
	if (!object(v) || !number(v.input) || !number(v.output) || (v.cached !== undefined && !number(v.cached))) return;
	const cached = v.cached ?? 0;
	if (cached > v.input) return;
	return { input: v.input, cached, newInput: v.input - cached, output: v.output };
}
function addTokens(sum: Tokens, value: Tokens) {
	for (const key of ["input", "cached", "newInput", "output"] as const) sum[key] += value[key];
}

/** Each call reads disk afresh: no session ledger, timestamps or cached aggregate. */
export function rebuildCostMetrics(root = RUNS_DIR, limit = 10) {
	const counts = Object.fromEntries(statuses.map((status) => [status, 0])) as Record<MetricStatus, number>;
	const tokens = emptyTokens();
	const diagnostics = {
		skippedRuns: 0,
		corruptFiles: 0,
		missingUsage: 0,
		missingCredits: 0,
		incompleteRetryRuns: 0,
		missingDuration: 0,
		invalidMergeReceipts: 0,
	};
	const recentMerged: {
		runId: string;
		agent: string;
		durationMs: number;
		newInput: number;
		output: number;
		fileCount: number;
		verifyCommand: string;
		mergedAt: string;
	}[] = [];
	let totalDispatches = 0,
		attempts = 0,
		credits = 0,
		wallTimeMs = 0;
	// run 集合从日志 settled 事实重建（B3 收口）：meta.json 的读端必须归零，删掉它视图不变。
	// usage/credits 仍来自 bridge-events.jsonl（日志不记逐 attempt 的 token），没有事件就计缺失。
	const fold = foldJournal(readAllJournalRootsSync(join(agentDir(), "orchestration")));
	for (const run of fold.status === "ok" ? fold.runs : []) {
		if (run.phase !== "settled" || typeof run.status !== "string") {
			diagnostics.skippedRuns++;
			continue;
		}
		const id = run.runId;
		const dir = join(root, id);
		if (!existsSync(dir)) continue; // 已剪枝的 run 不统计（与旧实现只扫磁盘上存在的目录同口径）
		let status = STATUS_FROM_JOURNAL[run.status];
		if (!status) {
			diagnostics.skippedRuns++;
			continue;
		}
		// blocked 是回执词表之外的 AgentReport 状态；settled 的 structured.status 与旧 meta 同口径
		if (["completed", "failed"].includes(status) && run.structured?.status === "blocked") status = "blocked";
		counts[status]++;
		totalDispatches++;
		const ended = new Map<string, RecordData>();
		const started = new Set<string>();
		const acceptEvent = (event: unknown) => {
			if (
				!object(event) ||
				event.schemaVersion !== 1 ||
				event.runId !== id ||
				typeof event.attemptId !== "string" ||
				!event.attemptId ||
				!object(event.payload)
			) {
				diagnostics.corruptFiles++;
				return;
			}
			if (event.type === "started") started.add(event.attemptId);
			if (event.type === "attempt-ended") ended.set(event.attemptId, event.payload);
		};
		const eventPath = join(dir, "bridge-events.jsonl");
		if (existsSync(eventPath)) {
			try {
				for (const line of readFileSync(eventPath, "utf8").split("\n").filter(Boolean)) {
					try {
						acceptEvent(JSON.parse(line));
					} catch {
						diagnostics.corruptFiles++;
					}
				}
			} catch {
				diagnostics.corruptFiles++;
			}
		}
		// 只认 bridge-events.jsonl 这一份：attempts.json 是同一批事件的副本（已停写）。
		// 为什么可以不给历史数据留兼容分支：写端顺序决定了 attempts.json **必然**伴随 jsonl——
		// emit() 先 append jsonl，append 成功才返回事件，只有在拿到事件之后才写 attempts.json
		// （bridge-events.ts:137）。所以"只有 attempts.json、没有 jsonl"除了手工删文件以外不可能出现；
		// 加一个兼容分支只会把不可能的状态变成需要长期维护的路径。
		const runTokens = emptyTokens();
		let durationMs = 0;
		const accumulate = (cost: RecordData, duration: unknown) => {
			const measured = usage(cost.tokens);
			if (measured) addTokens(runTokens, measured);
			else diagnostics.missingUsage++;
			if (number(cost.credits)) credits += cost.credits;
			else if (run.agent === "qoder") diagnostics.missingCredits++;
			if (number(duration)) durationMs += duration;
			else diagnostics.missingDuration++;
		};
		if (ended.size) {
			attempts += Math.max(started.size, ended.size);
			if (started.size > ended.size) diagnostics.incompleteRetryRuns++;
			for (const event of ended.values()) accumulate(object(event.cost) ? event.cost : {}, event.durationMs);
			for (const attempt of started) {
				if (!ended.has(attempt)) {
					diagnostics.missingUsage++;
					diagnostics.missingDuration++;
				}
			}
		} else {
			attempts += Math.max(started.size, 1);
			// 没有事件就没有逐 attempt 的 usage：计缺失，不用 meta 兜底（读端归零后不许再回读）
			accumulate({}, run.durationMs);
			if (started.size > 1) diagnostics.incompleteRetryRuns++;
		}
		addTokens(tokens, runTokens);
		wallTimeMs += durationMs;
		const merge = readMergeReceipt(dir);
		if (merge)
			recentMerged.push({
				runId: id,
				agent: run.agent ?? "unknown",
				durationMs,
				newInput: runTokens.newInput,
				output: runTokens.output,
				fileCount: merge.files.length,
				verifyCommand: merge.verifyCommand,
				mergedAt: merge.mergedAt,
			});
		else if (existsSync(join(dir, "merge.json"))) diagnostics.invalidMergeReceipts++;
	}
	recentMerged.sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt) || a.runId.localeCompare(b.runId));
	const merged = recentMerged.length;
	const insufficient = merged < 10 || Object.values(diagnostics).some((n) => n > 0);
	return {
		schemaVersion: 1,
		totalDispatches,
		counts,
		attempts,
		tokens,
		cacheHitRate: tokens.input ? tokens.cached / tokens.input : null,
		qoderCredits: credits,
		wallTimeMs,
		merged,
		costPerMergedChange: merged ? { tokens: (tokens.newInput + tokens.output) / merged, minutes: wallTimeMs / 60_000 / merged } : null,
		successRate: totalDispatches ? counts.completed / totalDispatches : null,
		mergeRate: totalDispatches ? merged / totalDispatches : null,
		diagnostics,
		recentMerged: recentMerged.slice(0, Math.max(1, Math.min(100, Math.trunc(limit) || 10))),
		sampleNotice: insufficient ? "样本不足，别据此调并发" : "仅描述统计；同类任务与并发对照尚未确证，不提供并发建议。",
		priceNotice,
		scopeNotice,
	};
}
export type CostMetricsSnapshot = ReturnType<typeof rebuildCostMetrics>;
export function createCostMetrics(root = RUNS_DIR) {
	return { snapshot: (limit = 10) => rebuildCostMetrics(root, limit) };
}
export type CostMetrics = ReturnType<typeof createCostMetrics>;

export function formatCostMetrics(m: CostMetricsSnapshot): string {
	const percent = (v: number | null) => (v === null ? "未知" : `${(v * 100).toFixed(1)}%`);
	return [
		`磁盘总派发 ${m.totalDispatches} · attempts ${m.attempts} · merged ${m.merged}`,
		Object.entries(m.counts)
			.map(([k, v]) => `${k}=${v}`)
			.join(" · "),
		`tokens input=${m.tokens.input} / cached=${m.tokens.cached} / 新计费 input=${m.tokens.newInput} / output=${m.tokens.output} · 缓存命中率 ${percent(m.cacheHitRate)}`,
		`qoder credits=${m.qoderCredits} · worker 总墙钟 ${(m.wallTimeMs / 60_000).toFixed(2)} 分钟`,
		m.costPerMergedChange
			? `cost per merged change：${m.costPerMergedChange.tokens.toFixed(1)} tokens（新 input + output） / ${m.costPerMergedChange.minutes.toFixed(2)} 分钟（含失败/重试）`
			: "cost per merged change：未知（零 merged）",
		`执行成功率 completed/总派发=${percent(m.successRate)} · 合并率 merged/总派发=${percent(m.mergeRate)}`,
		`缺失/跳过计数：${JSON.stringify(m.diagnostics)}；缺 usage 不等于零成本。`,
		m.sampleNotice,
		m.priceNotice,
		m.scopeNotice,
		"最近 merged（每个 run 最多计一次）：",
		...m.recentMerged.map(
			(r) =>
				`${r.runId} · ${r.agent} · ${(r.durationMs / 1000).toFixed(1)}s · 新 input=${r.newInput} · output=${r.output} · 文件=${r.fileCount} · verify=${r.verifyCommand}`,
		),
	].join("\n");
}
