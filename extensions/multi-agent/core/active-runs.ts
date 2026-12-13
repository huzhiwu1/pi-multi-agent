/**
 * 活动 run 登记表：只记"此刻正在跑的 run 目录 + 可续跑标识"。
 *
 * 为什么需要：用户选了"Pi 一退，进程全关，正在跑的那轮作废"这条路（比 socket 重连简单得多，
 * 而且 qoder 侧已实测跨进程不可重连）。但"作废"不能是无声的——退出时必须把这些 run
 * 标成 interrupted，下次启动才能明确告诉用户"哪个被打断了、怎么续跑"。
 *
 * 边界：纯内存 + 退出前落盘 `<runDir>/interrupted.json`；不持有进程句柄、不做回收判定
 * （回收仍归 core/reap-daemons.ts 与 worktree-reap）。
 */
import { join } from "node:path";
import { atomicWrite } from "./atomic-write.js";

export interface ActiveRun {
	runDir: string;
	agent: "codex" | "qoder";
	/** 续跑用的会话标识：codex=threadId，qoder=sessionId */
	resume?: string;
	profile?: string;
	startedAt: number;
}

const active = new Map<string, ActiveRun>();

export function noteRunStarted(entry: ActiveRun): void {
	active.set(entry.runDir, entry);
}

export function noteRunResumeId(runDir: string, resume: string | undefined): void {
	const hit = active.get(runDir);
	if (hit && resume) hit.resume = resume;
}

export function noteRunEnded(runDir: string): void {
	active.delete(runDir);
}

export function activeRuns(): ActiveRun[] {
	return [...active.values()];
}

/**
 * 退出时给每个还在跑的 run 写 `<runDir>/interrupted.json`。
 * 与 `store/reconcile-runs.ts` 配合：没走到这里（被 kill -9）就靠"心跳 pid 已死 + 陈旧"补，
 * 两个来源都指向同一条回执口径（failed + 未结账原因）。
 */
export function markInterrupted(now = Date.now()): ActiveRun[] {
	const marked: ActiveRun[] = [];
	for (const entry of active.values()) {
		try {
			// 原子写：退出路径随时可能被 kill，半截 JSON 会让 reconcile 读不出来（评审 set3 low）。
			atomicWrite(
				join(entry.runDir, "interrupted.json"),
				`${JSON.stringify({ at: now, agent: entry.agent, resume: entry.resume, profile: entry.profile }, null, 2)}\n`,
			);
			marked.push(entry);
		} catch {
			/* 落盘失败不该阻止退出 */
		}
	}
	active.clear();
	return marked;
}
