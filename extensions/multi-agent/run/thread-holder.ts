/**
 * 「这条 thread 此刻有没有**本机活持有者**」的唯一判据。
 *
 * 为什么需要单独一层：两个传输对"同一 thread 并发"的反应完全相反（见 DECISION-I-078 §2.5），
 * 而调用方要回答的问题只有一个——"我能不能接管这条会话"：
 * - codex（app-server）撞 `already has an active writer` 时，答案决定要不要 `thread/unsubscribe`
 *   （发出去就等于把别人的 writer 抢走，实测可复现）；
 * - qoder 撞 `already open` 时，答案决定"直接换新会话"还是"排队等它收工"。
 *
 * 为什么不能拿 `thread-lease` 在场当判据（评审 R2）：租约只在多轮派发时写
 * （`run/session-loop.ts`），单次 resume / 续跑都不写——"租约查无"既可能是没人持有，
 * 也可能是**我们自己正在跑**，于是真在飞的 run 会被判成陈旧。
 * `attempt.json` 是唯一**无条件**落盘的载体（`fenceRun` 每次派发写 ownerPid/attemptId，
 * 拿到会话后补 threadId），所以"活着"的事实以它为准，租约只是同一事实的加速缓存。
 *
 * 边界：只读文件与 /proc 判活，不做任何接管动作；跨机持有者本机探测不到，按 §5.4 的裁决
 * 保守处理（调用方拿到 undefined 时只做有界等待，不强夺）。
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { RUNS_DIR } from "../core/config.js";
import { processAlive } from "./leases.js";
import { threadLeaseHolder } from "./thread-lease.js";

export interface ThreadHolder {
	/** 持有者的 run 目录；来自租约时为空（租约不存 runDir）。 */
	runDir: string;
	pid: number;
	attemptId: string;
	source: "attempt" | "lease";
}

/** attempt.json 里判活只需要这四个字段，坏文件一律跳过（不猜）。 */
interface AttemptIdentity {
	threadId?: unknown;
	status?: unknown;
	ownerPid?: unknown;
	attemptId?: unknown;
}

export function localThreadHolder(
	threadId: string,
	runsRoot: string = RUNS_DIR,
	alive: (pid?: number) => boolean | undefined = processAlive,
	leaseHolder: (id: string) => { pid: number; attemptId: string } | undefined = threadLeaseHolder,
): ThreadHolder | undefined {
	const lease = leaseHolder(threadId);
	if (lease) return { runDir: "", pid: lease.pid, attemptId: lease.attemptId, source: "lease" };
	let entries;
	try {
		entries = readdirSync(runsRoot, { withFileTypes: true });
	} catch {
		// runs 根读不到（首次运行/权限）→ 无从证明有持有者，交给调用方按"未知"处理
		return undefined;
	}
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const runDir = join(runsRoot, entry.name);
		let attempt: AttemptIdentity;
		try {
			attempt = JSON.parse(readFileSync(join(runDir, "attempt.json"), "utf8")) as AttemptIdentity;
		} catch {
			continue;
		}
		if (!attempt || attempt.threadId !== threadId) continue;
		// status=done = 这次 attempt 已经结算，即使进程还活着也不算持有
		if (attempt.status !== "running") continue;
		const pid = typeof attempt.ownerPid === "number" ? attempt.ownerPid : undefined;
		// 进程已死 = 陈旧（可接管）；判不了（undefined）也按不可接管处理，宁可等
		if (alive(pid) !== true) continue;
		return {
			runDir,
			pid: pid ?? 0,
			attemptId: typeof attempt.attemptId === "string" ? attempt.attemptId : "",
			source: "attempt",
		};
	}
	return undefined;
}
