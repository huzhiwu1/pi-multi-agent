/**
 * 「名字 → 会话」的解析（B4：会话只存指针）。
 *
 * 为什么删掉 `codex-threads.json` 之后还需要这一层：`resume: "<名字>"` 是人对外的入口，
 * 名字只活在我们的编排日志里，而**会话 id 是 CLI 自己的事实**（`attempt.json.threadId` 是那次 run
 * 的指针，日志 settled 也带一份）。所以我们只做"名字 → threadId"的投影，不再自己维护第二份会话索引：
 * - 日志是多写者安全的（append-only + 每 owner 一个根），而旧的 JSON 索引是整体覆盖，
 *   两个 Pi 同时写会把对方的名字映射冲掉（实测顾虑见 I-081 同源）；
 * - 老 `codex-threads.json` 不读不迁（原则 2：不做旧版本兼容）。
 *
 * 边界：只读日志；日志不可用（未启用 / 全被清）时返回空表，调用方按"未找到会话"报错并指引用 runId。
 */
import { join } from "node:path";
import { agentDir } from "../core/config.js";
import { foldJournal } from "../orchestration/journal.js";
import { readAllJournalRootsSync } from "../orchestration/journal-days.js";

export interface JournalSession {
	name: string;
	threadId: string;
	/** 会话绑定的工作目录：跨目录 resume 要 fork（沿用旧 `ThreadRecord.cwd` 的语义）。 */
	cwd?: string;
	lastActiveAt: number;
	/** 同名会话被续过几次（展示用：`/codex runs` 尾部那句"N 轮"）。 */
	runs: number;
}

/**
 * 名字 → 会话指针（按最后活动时间倒序）。
 *
 * 一个名字可能对应多轮（同名重派）：取**最近一次**带 threadId 的那条；`runs` 是这个名字的总轮数。
 * 没有 threadId 的 run 不参与（它要么没建成会话，要么是老记录）。
 */
export function namedSessions(limit = 8): JournalSession[] {
	const fold = foldJournal(readAllJournalRootsSync(join(agentDir(), "orchestration")));
	// fold 失败（任一链坏）时按"没有可用会话"处理：解析失败可以给可操作的错误，
	// 编造一个 threadId 去 resume 只会撞 already open 一类的错，更难查。
	if (fold.status !== "ok") return [];
	const byName = new Map<string, JournalSession>();
	for (const run of fold.runs) {
		const name = String(run.name ?? "").trim();
		const threadId = typeof run.threadId === "string" ? run.threadId : undefined;
		if (!name || !threadId) continue;
		const at = Number(run.startedAt ?? run.lastAt ?? 0) || 0;
		const previous = byName.get(name);
		if (!previous) {
			byName.set(name, { name, threadId, ...(run.cwd ? { cwd: run.cwd } : {}), lastActiveAt: at, runs: 1 });
			continue;
		}
		previous.runs += 1;
		// 只换指针，不换"这个名字做过几轮"——后者是累计事实。
		if (at >= previous.lastActiveAt)
			byName.set(name, {
				...previous,
				threadId,
				...(run.cwd ? { cwd: run.cwd } : {}),
				lastActiveAt: at,
			});
	}
	return [...byName.values()].sort((left, right) => right.lastActiveAt - left.lastActiveAt).slice(0, Math.max(0, limit));
}

/** 按名字取一条；名字对不上返回 undefined（调用方负责给可操作的错误文案）。 */
export function resolveNamedSession(name: string): JournalSession | undefined {
	return namedSessions(Number.MAX_SAFE_INTEGER).find((session) => session.name === name);
}
