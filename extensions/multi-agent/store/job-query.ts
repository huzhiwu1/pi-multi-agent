/**
 * Job 查找与排序。为什么列 job 从日志重建（B3 收口）：meta.json 即将降级为可重建派生，
 * 唯一真相是编排日志的 settled 事实——jobId/name/startedAt 都记在里面，删掉 meta 后视图不变。
 * 日志坏/读不到时按"没有匹配"处理（与旧实现读不到 meta 同口径），fold 的链校验兜底损坏判定。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Job } from "../core/types.js";
import { agentDir } from "../core/config.js";
import { foldJournal } from "../orchestration/journal.js";
import { readAllJournalRootsSync } from "../orchestration/journal-days.js";
import { JOB_SNAPSHOT_LIST_LIMIT } from "./job-snapshots.js";

export function orderAndLimitJobSnapshots(jobs: Job[], limit = JOB_SNAPSHOT_LIST_LIMIT): { jobs: Job[]; remaining: number } {
	const ordered = [...jobs].sort((left, right) => right.startedAt - left.startedAt);
	return { jobs: ordered.slice(0, limit), remaining: Math.max(0, ordered.length - limit) };
}

export function findRunsByJobId(root: string, jobId: string): { dirs: string[]; metas: unknown[] } {
	const dirs: string[] = [],
		metas: unknown[] = [];
	const fold = foldJournal(readAllJournalRootsSync(join(agentDir(), "orchestration")));
	if (fold.status === "log-incomplete") return { dirs, metas };
	// 顺序必须与"读 meta.json 的旧口径"一致，否则删掉派生文件后列表顺序会漂移
	// （对账用例就是靠这个抓出来的：同一批 run，两种来源给出的顺序不同）。
	const runs = [...fold.runs].sort(
		(left, right) => (right.startedAt ?? right.lastAt) - (left.startedAt ?? left.lastAt) || left.runId.localeCompare(right.runId),
	);
	for (const run of runs) {
		if (run.jobId !== jobId) continue;
		if (!existsSync(join(root, run.runId))) continue; // 只列磁盘上还在的 run 目录
		dirs.push(run.runId);
		// 视图重建用的派生记录：字段与旧 meta.json 读取同名同义，resolveJobQuery 不改调用口径
		metas.push({ name: run.name, status: run.status, startedAt: run.startedAt ?? run.lastAt });
	}
	return { dirs, metas };
}

export function resolveJobQuery(memoryJobs: Map<string, Job>, snapshots: Job[], want: string, runsRoot: string) {
	const found = memoryJobs.get(want) ? { job: memoryJobs.get(want)!, matchedBy: "id" as const } : matchSnapshot(snapshots, want);
	if (found?.matchedBy === "ambiguous" || found?.job) return found;
	const runs = findRunsByJobId(runsRoot, want);
	if (!runs.dirs.length) return found;
	const meta = runs.metas[0] as Record<string, unknown>;
	return {
		job: {
			id: want,
			label: String(meta.name ?? want),
			status: "running" as const,
			startedAt: Number(meta.startedAt ?? Date.now()),
			results: [],
			runDirs: runs.dirs,
		},
		matchedBy: "id" as const,
	};
}

export function matchSnapshot(
	snapshots: Job[],
	want: string,
): { job?: Job; matchedBy: "id" | "run" | "ambiguous"; matches?: string[] } | undefined {
	const exact = snapshots.find((job) => job.id === want);
	if (exact) return { job: exact, matchedBy: "id" };
	for (const job of snapshots) if ((job.runDirs ?? []).includes(want)) return { job, matchedBy: "run" };
	if (want.length < 5) return undefined;
	const matched = snapshots.flatMap((job) =>
		(job.runDirs ?? []).some((dir) => dir.startsWith(want) || want.startsWith(dir)) ? [job] : [],
	);
	const unique = [...new Map(matched.map((job) => [job.id, job])).values()];
	if (unique.length > 1) return { matchedBy: "ambiguous", matches: unique.map((job) => job.id) };
	if (unique.length === 1) return { job: unique[0], matchedBy: "run" };
	return undefined;
}
