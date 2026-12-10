/**
 * "这个 run 到底是活着还是已经死了"的判据。
 *
 * 现场（ISSUES 2026-12-10，job `mxh6uegm-6d5`）：`codex_job` 报 `running · 658s`，
 * 但 `briefing.md` 与 `events.jsonl` 都是 0 字节、`ps` 里没有任何进程。用户只能人工 ps + 看文件大小，
 * 而且这段时间无法安全取消（另一个 issue：cancel 会把调用方 shell 一起杀）。
 *
 * 判据分两级，**只有确定性的才下结论**：
 * - `dead`：brief 根本没写进去（0 字节或缺失）→ 进程连开始都没开始，可以直接报死；
 * - `suspect`：events 从启动起就是 0 字节且已过 grace、或长时间无增长 → 只提示，不改状态。
 *   长思考的任务 events 也可能稀疏，误判成"死"的代价比"多等一会儿"高。
 */
import { statSync } from "node:fs";
import { join } from "node:path";

export interface RunHealth {
	kind: "dead" | "suspect";
	reason: string;
}

const START_GRACE_MS = 60_000;
const SILENT_MS = 300_000;

function sizeOf(path: string): number | undefined {
	try {
		return statSync(path).size;
	} catch {
		return undefined;
	}
}

export function inspectRunHealth(runDir: string, now = Date.now(), startedAt?: number): RunHealth | undefined {
	const brief = sizeOf(join(runDir, "briefing.md"));
	// 确定死：brief 是派发前同步写的，0 字节说明进程在真正开始前就没了。
	if (brief === 0) return { kind: "dead", reason: "briefing.md 为 0 字节：进程在开始前就退出了" };
	if (brief === undefined) return { kind: "dead", reason: "briefing.md 不存在：派发未完成即中断" };

	let events: number | undefined;
	let eventsAt: number | undefined;
	try {
		const stat = statSync(join(runDir, "events.jsonl"));
		events = stat.size;
		eventsAt = stat.mtimeMs;
	} catch {
		events = undefined;
	}
	const age = startedAt ? now - startedAt : undefined;
	if (events === 0 && age !== undefined && age > START_GRACE_MS)
		return { kind: "suspect", reason: `events.jsonl 从启动至今 0 字节（已 ${Math.round(age / 1000)}s）` };
	if (events && eventsAt !== undefined && now - eventsAt > SILENT_MS)
		return { kind: "suspect", reason: `events.jsonl 已 ${Math.round((now - eventsAt) / 1000)}s 无增长` };
	return undefined;
}

/** 人话后缀：接在 `job xxx · running · 658s` 后面。 */
export function describeRunHealth(health: RunHealth): string {
	return health.kind === "dead"
		? `⚠ 已死（${health.reason}）——不要等它：用 /codex jobs 确认后重派`
		: `⚠ 疑似卡死（${health.reason}）——先 ps 确认进程是否存在，再决定重派`;
}
