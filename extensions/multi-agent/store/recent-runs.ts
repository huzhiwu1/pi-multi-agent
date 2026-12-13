import { existsSync } from "node:fs";
import { join } from "node:path";
import { agentDir, RUNS_DIR } from "../core/config.js";
import { foldJournal } from "../orchestration/journal.js";
import { readAllJournalRootsSync } from "../orchestration/journal-days.js";

/**
 * 从编排日志取出 run 摘要（startedAt/name/status/profile）。
 *
 * 为什么不再读 meta.json：日志是唯一真相，meta 是即将删除的派生文件。读日志还有一个好处——
 * 归档过的 run 仍然可读（跨天 + archive.jsonl），而 meta 只活在 run 目录里。
 * 读不到日志时返回空数组：与旧实现"读不到 meta 就跳过"同口径，不制造假数据。
 */
function journalRuns(): { runId: string; name?: string; status?: string; startedAt?: number; profile?: string }[] {
	const fold = foldJournal(readAllJournalRootsSync(join(agentDir(), "orchestration")));
	if (fold.status !== "ok") return [];
	return fold.runs.map((run) => ({
		runId: run.runId,
		name: run.name,
		status: run.status,
		startedAt: run.startedAt ?? run.lastAt,
		profile: run.profile,
	}));
}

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
		dirs = journalRuns()
			.map((run) => run.runId)
			.filter((id) => existsSync(join(RUNS_DIR, id)))
			// run id 是时间前缀，倒序即最近的在前。
			// **不能在这里截断**：窗口外/已剪枝的记录也会占用 limit，
			// 结果窗口内本来有效的记录根本没被读到（实测：清理过一半的目录会让 /codex runs 少显示几条）。
			.sort()
			.reverse();
	} catch {
		return out;
	}
	const byId = new Map(journalRuns().map((run) => [run.runId, run]));
	for (const dir of dirs) {
		const runDir = join(RUNS_DIR, dir);
		const run = byId.get(dir);
		const startedAt = Number(run?.startedAt ?? 0);
		const name = String(run?.name ?? "").trim();
		if (!name || !Number.isFinite(startedAt) || startedAt < since) continue;
		out.push({ name, runDir, startedAt, status: run?.status });
		if (out.length >= limit) break;
	}
	return out.sort((a, b) => b.startedAt - a.startedAt);
}

/**
 * 近 `withinMs` 内各账户（profile）的派发次数。
 *
 * 用途是让"账户额度有没有被用起来"可见：`delegate` 的账户清单会带上这个数字，
 * 模型才看得到"默认账户被用了 12 次、另外两个 0 次"，越用越偏的情况才有机会自纠。
 * 只读编排日志的 settled 事实（不读回执与报告）。
 */
export function profileUsage(withinMs = 24 * 60 * 60_000, limit = 200): Record<string, number> {
	const since = Date.now() - Math.max(0, withinMs);
	const counts: Record<string, number> = {};
	let seen = 0;
	for (const run of journalRuns().sort((left, right) => (right.startedAt ?? 0) - (left.startedAt ?? 0))) {
		const startedAt = Number(run.startedAt ?? 0);
		if (!Number.isFinite(startedAt) || startedAt < since) continue;
		const profile = String(run.profile ?? "").trim();
		if (profile) counts[profile] = (counts[profile] ?? 0) + 1;
		if (++seen >= limit) break;
	}
	return counts;
}
