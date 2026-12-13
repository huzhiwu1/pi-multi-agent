import type { Job, RunResult } from "../core/types.js";

/**
 * 从磁盘快照重建一个后台任务。
 *
 * 抽出来有两个原因：`runs.ts` 已顶到 450 行的 lint 上限；
 * 以及「接管范围」这条产品规则值得单独有测试（见 recovery-cwd.test.ts）。
 *
 * 规则：只接管 `scopeCwd` 同目录的任务类；记录与 run 都没有 cwd 的老数据仍然接管，避免变成孤儿。
 */
export function recoveredJob(input: {
	id: string;
	record?: Record<string, any>;
	runs: { result: RunResult; cwd?: string; startedAt?: number }[];
	status: Job["status"];
	scopeCwd: string;
}): Job | undefined {
	const { id, record, runs, status, scopeCwd } = input;
	// cwd 只认 settled 日志（spec §5.4 裁决）：jobSnapshot.cwd 只是历史拷贝，拿它兜底会让
	// 接管范围随读取顺序漂移。拿不到 = 老数据，按产品规则仍然接管（不丢老任务），但不猜 cwd。
	const cwd = runs.find(({ cwd }) => typeof cwd === "string")?.cwd;
	if (typeof cwd === "string" && cwd !== scopeCwd) return undefined;
	const recordedStart = typeof record?.startedAt === "number" ? record.startedAt : undefined;
	// run 的起始时间只从回执/日志来（meta 退役）：都没有时用"当下"不是精确值，
	// 但只是排序与时长展示，比丢字段强；不拿它做任何判活决定。
	const startedAt = recordedStart ?? Math.min(...runs.map(({ startedAt }) => startedAt ?? Date.now()));
	const recordedResults = Array.isArray(record?.results) ? (record.results as RunResult[]) : undefined;
	const results =
		recordedResults && !["running", "awaiting"].includes(String(record?.status)) ? recordedResults : runs.map(({ result }) => result);
	return {
		id,
		label: record?.label ?? runs[0]?.result.name ?? id,
		status,
		startedAt,
		finishedAt: record?.finishedAt,
		...(cwd ? { cwd } : {}),
		results,
	} as Job;
}
