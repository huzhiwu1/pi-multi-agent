/**
 * 跨会话"谁在写这个仓库"的在场标记。
 *
 * 为什么不用共享租约：租约（`run/leases.ts`）是**准入闸门**——它拦派发，而且一旦启用就把
 * qoder 挡在门外（`bridge/transport.ts` 里 qoder 明确要求"未绑定租约"）。用它来做
 * "两个 Pi 窗口别互踩"属于拿闸门当探测器，代价是关掉一整条传输。
 *
 * 这里只做**探测**：谁在写、写得动没动。判据读不到就当作没人写（宁可不隔离，也不要误判）；
 * 真正的写冲突后果由验证器兜底（changed-files-mismatch / base-drift）。
 *
 * 一致性：一个文件一个人，靠 `pid + 单调时间戳` 保证唯一；清理按 TTL，进程被 kill -9 也不会留尸体。
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { agentDir } from "../core/config.js";
import { createHash } from "node:crypto";
import { repositoryKey } from "../core/sys.js";

/** 心跳多久没更新就认为这个写者不在了。取 10 分钟：比任何单轮工具调用都长，又远短于一个长任务。 */
const PRESENCE_TTL_MS = 600_000;

// 惰性读 agentDir()：这个目录在边界上（多会话/测试都会改 PI_AGENT_DIR），
// 模块加载时定格会让"换个目录再试"直接失效（实测踩过）。
const presenceRoot = () => join(agentDir(), "active-writers");

function repoScope(cwd: string): string {
	// 按仓库根而不是 cwd：不同子目录仍是同一棵工作树。仓库根由调用方给（orchestrator 已算好）。
	return join(presenceRoot(), createHash("sha256").update(repositoryKey(cwd)).digest("hex").slice(0, 16));
}

/** 本进程已登记的写者：允许按 runId 收工清理，避免进度里到处传句柄。 */
const active = new Map<string, WriterPresence>();

export interface WriterPresence {
	/** 写者唯一键（存盘名）。 */
	readonly key: string;
	/** 刷新"我还活着"；长任务必须在进度事件里反复调，否则会过期成"没人写"。 */
	touch(): void;
	/** 收工清理；幂等，失败不影响任务结论。 */
	clear(): void;
}

/**
 * 声明"本 run 正在这个仓库里写"，返回可 touch/clear 的句柄。
 * 磁盘不可写时返回 undefined 而不是抛错：探测能力缺失不该让任务失败。
 */
export function announceWriter(repoRoot: string, runId: string): WriterPresence | undefined {
	const dir = repoScope(repoRoot);
	const key = `${process.pid}-${runId}`;
	const file = join(dir, `${key}.json`);
	const body = () => JSON.stringify({ pid: process.pid, runId, hostname: hostname(), at: Date.now() });
	try {
		mkdirSync(dir, { recursive: true });
		writeFileSync(file, body());
	} catch {
		return undefined;
	}
	const handle: WriterPresence = {
		key,
		touch() {
			try {
				writeFileSync(file, body());
			} catch {
				// 刷不上就等着过期：一次失败不该打断正在干活的任务
			}
		},
		clear() {
			active.delete(runId);
			try {
				rmSync(file, { force: true });
			} catch {}
		},
	};
	active.set(runId, handle);
	return handle;
}

/** 按 runId 收工清理（调用点拿到的是 result，不持有句柄）。幂等。 */
export function retireWriter(runId: string): void {
	active.get(runId)?.clear();
}

/**
 * 同一仓库上**别的进程**还有几个写者在活动。
 *
 * 读不懂/过期的文件一律跳过：一条坏标记不该让所有派发都变成"有冲突"（那样每个任务都开 worktree，
 * 反而把并发能力废掉）。本进程自己的标记不算——否则每次派发都会把自己判成冲突。
 */
export function foreignWriters(repoRoot: string, now = Date.now()): number {
	let names: string[];
	try {
		names = readdirSync(repoScope(repoRoot));
	} catch {
		return 0;
	}
	let count = 0;
	for (const name of names) {
		try {
			const record = JSON.parse(readFileSync(join(repoScope(repoRoot), name), "utf8")) as { pid?: number; at?: number };
			if (typeof record?.pid !== "number" || typeof record.at !== "number") continue;
			if (record.pid === process.pid) continue;
			if (now - record.at > PRESENCE_TTL_MS) continue;
			count++;
		} catch {
			continue;
		}
	}
	return count;
}
