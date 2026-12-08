import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { RUNS_DIR } from "../core/config.js";
import { readMergeReceipt } from "./runs.js";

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
	const read = (path: string): RecordData | undefined => {
		if (!existsSync(path)) return;
		try {
			const data: unknown = JSON.parse(readFileSync(path, "utf8"));
			if (object(data)) return data;
		} catch {}
		diagnostics.corruptFiles++;
		return undefined;
	};
	let dirs: string[] = [];
	try {
		dirs = readdirSync(root, { withFileTypes: true })
			.filter((d) => d.isDirectory())
			.map((d) => d.name)
			.sort();
	} catch {
		if (existsSync(root)) diagnostics.corruptFiles++;
	}
	for (const id of dirs) {
		const dir = join(root, id);
		// Batch manifests/other folders are not worker dispatches.
		if (!["meta.json", "result.json", "attempts.json", "bridge-events.jsonl"].some((f) => existsSync(join(dir, f)))) continue;
		const meta = read(join(dir, "meta.json"));
		if (!meta || !statuses.includes(meta.status) || (meta.id !== undefined && meta.id !== id)) {
			diagnostics.skippedRuns++;
			continue;
		}
		const result = read(join(dir, "result.json"));
		const snapshot = { ...result, ...meta };
		let status = meta.status as MetricStatus;
		// blocked is an AgentReport status, not a runner Status; awaiting/orphaned retain precedence.
		if (["completed", "failed"].includes(status) && snapshot.structured?.status === "blocked") status = "blocked";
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
		const ledger = read(join(dir, "attempts.json"));
		if (ledger) {
			if (ledger.schemaVersion === 1 && ledger.runId === id && Array.isArray(ledger.attempts)) ledger.attempts.forEach(acceptEvent);
			else diagnostics.corruptFiles++;
		}
		const runTokens = emptyTokens();
		let durationMs = 0;
		const accumulate = (cost: RecordData, duration: unknown) => {
			const measured = usage(cost.tokens);
			if (measured) addTokens(runTokens, measured);
			else diagnostics.missingUsage++;
			if (number(cost.credits)) credits += cost.credits;
			else if (snapshot.agent === "qoder") diagnostics.missingCredits++;
			if (number(duration)) durationMs += duration;
			else diagnostics.missingDuration++;
		};
		if (ended.size) {
			const observed = new Set([...started, ...ended.keys()]).size;
			attempts += Math.max(observed, number(snapshot.attempts) ? snapshot.attempts : 0);
			if (snapshot.attempts > ended.size) diagnostics.incompleteRetryRuns++;
			for (const event of ended.values()) accumulate(object(event.cost) ? event.cost : {}, event.durationMs);
			for (const attempt of started) {
				if (!ended.has(attempt)) {
					diagnostics.missingUsage++;
					diagnostics.missingDuration++;
				}
			}
		} else {
			attempts += Math.max(started.size, number(snapshot.attempts) ? snapshot.attempts : 1);
			accumulate({ tokens: meta.usage ?? result?.usage, credits: meta.credits ?? result?.credits }, snapshot.durationMs);
			// Old snapshots contain only the last attempt. Do not multiply its usage to invent history.
			if (snapshot.attempts > 1 || started.size > 1) diagnostics.incompleteRetryRuns++;
		}
		addTokens(tokens, runTokens);
		wallTimeMs += durationMs;
		const merge = readMergeReceipt(dir);
		if (merge)
			recentMerged.push({
				runId: id,
				agent: snapshot.agent ?? "unknown",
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

export function registerCostCommand(pi: ExtensionAPI, metrics?: CostMetrics) {
	if (!metrics) return;
	pi.registerCommand("codex-cost", {
		description: "磁盘重建交付成本：/codex-cost [--json] [--limit N]（默认最近 10 次 merged）",
		handler: async (args, ctx) => {
			const parts = (args ?? "").trim().split(/\s+/).filter(Boolean);
			let json = false,
				limit = 10;
			for (let i = 0; i < parts.length; i++) {
				if (parts[i] === "--json") json = true;
				else if (parts[i] === "--limit" && /^\d+$/.test(parts[i + 1] ?? "")) limit = Number(parts[++i]);
				else return ctx.ui.notify("用法：/codex-cost [--json] [--limit N]（N=1..100）", "warning");
			}
			if (limit < 1 || limit > 100) return ctx.ui.notify("用法：/codex-cost [--json] [--limit N]（N=1..100）", "warning");
			const snapshot = metrics.snapshot(limit);
			ctx.ui.notify(json ? JSON.stringify(snapshot, null, 2) : formatCostMetrics(snapshot), "info");
		},
	});
}
