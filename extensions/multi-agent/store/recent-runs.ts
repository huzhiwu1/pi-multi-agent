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
			// 结果窗口内本来有效的记录根本没被读到（实测：清理过一半的目录会让 /codex runs 少显示几条）。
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

/**
 * 近 `withinMs` 内各账户（profile）的派发次数。
 *
 * 用途是让"账户额度有没有被用起来"可见：`delegate` 的账户清单会带上这个数字，
 * 模型才看得到"默认账户被用了 12 次、另外两个 0 次"，越用越偏的情况才有机会自纠。
 * 只读 meta.json（一次派发一个文件），不读回执与报告，几十个目录的量级可以接受。
 */
export function profileUsage(withinMs = 24 * 60 * 60_000, limit = 200): Record<string, number> {
	const since = Date.now() - Math.max(0, withinMs);
	const counts: Record<string, number> = {};
	let dirs: string[] = [];
	try {
		dirs = (readdirSync(RUNS_DIR, { withFileTypes: true }) as any[])
			.filter((entry: any) => entry.isDirectory())
			.map((entry: any) => entry.name)
			.sort()
			.reverse();
	} catch {
		return counts;
	}
	let seen = 0;
	for (const dir of dirs) {
		let meta: Record<string, any>;
		try {
			meta = JSON.parse(readFileSync(join(RUNS_DIR, dir, "meta.json"), "utf8"));
		} catch {
			continue;
		}
		const startedAt = Number(meta?.startedAt ?? 0);
		if (!Number.isFinite(startedAt) || startedAt < since) continue;
		const profile = String(meta?.profile ?? "").trim();
		if (profile) counts[profile] = (counts[profile] ?? 0) + 1;
		if (++seen >= limit) break;
	}
	return counts;
}
