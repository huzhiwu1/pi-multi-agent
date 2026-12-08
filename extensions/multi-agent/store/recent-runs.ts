import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { RUNS_DIR } from "../core/config.js";

/** 一次派发的轻量摘要，用来挡住「同名任务重复派发」。 */
export interface RecentRunSummary {
	name: string;
	runDir: string;
	startedAt: number;
	status?: string;
}

/**
 * 最近 `withinMs` 内发起过的任务（按发起时间倒序）。
 *
 * 为什么要这个：同名任务重复派发是最贵的浪费——实测同一天对同一目标派了两次
 * `sidebar-preopen-speed`，第二次又花 5.6 分钟和 166 万输入 token 得到同样的结论。
 * 派发前查一次台账，比事后读两份报告便宜得多。
 */
export function recentRuns(withinMs: number, limit = 40): RecentRunSummary[] {
	const since = Date.now() - Math.max(0, withinMs);
	const out: RecentRunSummary[] = [];
	let dirs: string[] = [];
	try {
		dirs = (readdirSync(RUNS_DIR, { withFileTypes: true }) as any[])
			.filter((entry: any) => entry.isDirectory())
			.map((entry: any) => entry.name)
			// run id 是时间前缀，倒序即最近的在前。
			// **不能在这里截断**：没有 meta.json 的目录也会占用 limit，
			// 结果窗口内本来有效的记录根本没被读到（实测：清理过一半的目录会让 /codex-runs 少显示几条）。
			.sort()
			.reverse();
	} catch {
		return out;
	}
	for (const dir of dirs) {
		const runDir = join(RUNS_DIR, dir);
		let meta: Record<string, any>;
		try {
			meta = JSON.parse(readFileSync(join(runDir, "meta.json"), "utf8"));
		} catch {
			continue;
		}
		const startedAt = Number(meta?.startedAt ?? 0);
		const name = String(meta?.name ?? "").trim();
		if (!name || !Number.isFinite(startedAt) || startedAt < since) continue;
		out.push({ name, runDir, startedAt, status: meta?.status ? String(meta.status) : undefined });
		if (out.length >= limit) break;
	}
	return out.sort((a, b) => b.startedAt - a.startedAt);
}
