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
	runs: { meta: Record<string, any>; result: RunResult }[];
	status: Job["status"];
	scopeCwd: string;
}): Job | undefined {
	const { id, record, runs, status, scopeCwd } = input;
	// record 来自磁盘（可能是旧版本写的、也可能被人改过），当成 unknown 逐字段校验：
	// 直接 `record.cwd` 会让一个坏字段（比如数字/对象）覆盖掉 run 里的合法 cwd，然后整条任务被判成"目录不匹配"。
	const recordedCwd = typeof record?.cwd === "string" ? record.cwd : undefined;
	const cwd = recordedCwd ?? runs.find(({ meta }) => typeof meta.cwd === "string")?.meta.cwd;
	if (typeof cwd === "string" && cwd !== scopeCwd) return undefined;
	const recordedStart = typeof record?.startedAt === "number" ? record.startedAt : undefined;
	const startedAt = recordedStart ?? Math.min(...runs.map(({ meta }) => meta.startedAt ?? Date.now()));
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
