import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { AGENT_DIR, KEEP_DAYS, KEEP_RUNS, MAX_TOTAL_BYTES, RUNS_DIR } from "../core/config.js";
import { loadAgentsConfig } from "../core/agents-config.js";
import { dirSize } from "../core/shell.js";
import { atomicJson, identityAlive, processAlive, processStart, type ProcessIdentity } from "../core/sys.js";
import type { Job, RunResult, SharedLeases } from "../core/types.js";
import { recoveredJob } from "./job-record.js";
import { loadJobSnapshots } from "./job-snapshots.js";

// Existing disk readers keep their import paths while each persisted format has one owner.
export { readReportArtifact, readVerifiedArtifact, writeReportArtifact } from "./report-artifact.js";
export {
	archiveMemoryReceipt,
	memoryReceipt,
	prepareMergeReceipt,
	readArchivedMemoryReceipt,
	readMemoryReceipt,
	readMergeReceipt,
	writeMemoryReceipt,
	writeMergeReceipt,
} from "./merge-receipt.js";
export type { MemoryReceiptFile } from "./merge-receipt.js";
export { leaseMeta, updateMeta, writeRunningMeta } from "./run-meta.js";
export { loadThreads, saveThreads } from "./threads.js";

type RecoveredRun = { meta: Record<string, any>; result: RunResult };
function recoveredJobStatus(
	record: Record<string, any> | undefined,
	runs: RecoveredRun[],
	host: string,
	terminal: boolean | undefined,
	/** 本进程是否还持有这个作业的控制器（detach 时 state.jobs 里有 abort）。 */
	ownedInMemory = false,
): Job["status"] {
	// **"快照写着 running" ≠ "还在跑"**。实测（2026-12-13）：/reload 之后页脚显示 4 个 agent 在跑，
	// 实际只有 2 个——另外三个是 12~15 小时前的快照，owner pid 恰好还是当前进程（reload 前后 pid 不变），
	// 于是 `identityAlive` 判"活着"，磁盘 meta 也还写着 running，它们就永远显示在跑。
	// 判据：owner 是本进程、但内存里没有对应的控制器 → 这个作业本会话根本没在跑（内存态随 reload 丢了）。
	if (record?.ownerPid === process.pid && !ownedInMemory) return terminal ? record.status : "orphaned";
	const running = runs.some(({ meta }) => meta.status === "running");
	const recordAlive =
		record?.hostname === host ? identityAlive({ pid: record.ownerPid, processStart: record.ownerStart } as ProcessIdentity) : undefined;
	return terminal
		? record!.status
		: running || (record?.status === "running" && recordAlive !== false)
			? "running"
			: runs.some(({ meta }) => meta.status === "orphaned") || record?.status === "running"
				? "orphaned"
				: runs.some(({ meta }) => meta.status === "awaiting")
					? "awaiting"
					: runs.every(({ meta }) => meta.status === "completed")
						? "done"
						: "failed";
}

/**
 * Reconstruct detached jobs without replaying tasks or inventing remote cancellation.
 *
 * `scopeCwd` 决定「接管哪些任务」：只接管在同一个工作目录里发起的任务。
 * 理由：board 是实时进度流，两个 Pi 窗口各自接管对方目录的任务会导致重复通知、
 * 甚至让 A 窗口看到 B 窗口任务在等回答。跨目录任务留给它自己的窗口，
 * `/codex jobs` 仍然从磁盘快照读全局列表（管理视角不受影响）。
 * 历史记录没有 cwd 字段的按「无法判断」处理，仍然接管，避免老任务变成孤儿。
 */
export function createRunRecovery(
	root = RUNS_DIR,
	jobsRoot = join(AGENT_DIR, "codex-jobs"),
	leases?: SharedLeases,
	scopeCwd: string = process.cwd(),
) {
	const host = hostname();
	const owner = { pid: process.pid, processStart: processStart(process.pid) ?? "" };
	const read = (path: string): Record<string, any> => {
		try {
			const data = JSON.parse(readFileSync(path, "utf8"));
			return data && typeof data === "object" && !Array.isArray(data) ? data : {};
		} catch {
			return {};
		}
	};
	const entries = (path: string) => {
		try {
			return readdirSync(path);
		} catch {
			return [];
		}
	};
	const jobPath = (id: string) => {
		if (!/^[\w-]+$/.test(id)) throw new Error("Invalid job ID");
		return join(jobsRoot, `${id}.json`);
	};
	function save(job: Job) {
		mkdirSync(jobsRoot, { recursive: true });
		const { abort: _abort, ...snapshot } = job;
		atomicJson(jobPath(job.id), { schemaVersion: 1, ...snapshot, ownerPid: owner.pid, ownerStart: owner.processStart, hostname: host });
		// Job snapshots follow the run retention window; never expire an unfinished batch.
		const finished = entries(jobsRoot)
			.map((name) => ({ name, record: read(join(jobsRoot, name)) }))
			.filter(({ record }) => record.finishedAt && !["running", "awaiting"].includes(record.status))
			.sort((a, b) => b.record.finishedAt - a.record.finishedAt);
		for (const [index, item] of finished.entries()) {
			if (index >= KEEP_RUNS || item.record.finishedAt < Date.now() - KEEP_DAYS * 86400_000)
				rmSync(join(jobsRoot, item.name), { force: true });
		}
	}
	/**
	 * 判活：pid 优先，其次看作业。
	 *
	 * 为什么加第二层（实测）：SDK 传输的 run 目录里没有 heartbeat.json，
	 * `meta.pid` 也只在旧路径写，于是"作业还在跑"被误标成 orphaned——
	 * 用户看到的是"没有 agent 在跑，却有个作业在收尾"。
	 * 顺序固定：子进程活着就是活着（保持旧语义）；否则问作业（内存 → 磁盘快照，
	 * 快照让 Pi 重启后仍能判）。
	 */
	function runAlive(meta: Record<string, any>): boolean | undefined {
		if (meta.hostname && meta.hostname !== host) return undefined;
		if (meta.leaseId && leases) {
			const live = leases.alive(meta.leaseId);
			if (live !== false) return live;
		}
		// A surviving CLI must keep a run alive after its Pi owner dies.
		if (meta.pid) {
			const child = processAlive(meta.pid);
			if (child !== false || !meta.ownerPid) return child;
		}
		const owner = processAlive(meta.ownerPid);
		if (owner !== false) return owner;
		if (meta.jobId && jobRunning(meta.jobId)) return true;
		return owner;
	}
	/** 作业是否仍在跑：内存表优先，其次读带校验的磁盘快照（Pi 重启后仍可用）。 */
	function jobRunning(jobId: string): boolean {
		for (const job of jobsRef?.values() ?? []) {
			if (job.id === jobId) return job.status === "running";
		}
		try {
			// 用实例的 jobsRoot（默认 ~/.pi/agent/codex-jobs），不要写死路径：测试与自定义目录都要能用。
			return loadJobSnapshots(jobsRoot).jobs.some((snapshot) => snapshot.id === jobId && snapshot.status === "running");
		} catch {
			return false;
		}
	}
	let jobsRef: Map<string, Job> | undefined;
	function refresh(jobs: Map<string, Job>) {
		jobsRef = jobs;
		const grouped = new Map<string, { meta: Record<string, any>; result: RunResult }[]>();
		for (const id of entries(root)) {
			const dir = join(root, id),
				path = join(dir, "meta.json");
			const meta = read(path);
			if (meta.status === "running" && runAlive(meta) === false) {
				meta.status = "orphaned";
				atomicJson(path, meta);
			}
			if (!meta.jobId) continue;
			const result = {
				exitCode: null,
				durationMs: 0,
				usage: { input: 0, cached: 0, output: 0, reasoning: 0 },
				commands: [],
				messages: [],
				lastMessage: "",
				truncated: false,
				...meta,
				status: meta.status,
				id,
				name: meta.name ?? id,
				runDir: dir,
			} as RunResult;
			if (!grouped.has(meta.jobId)) grouped.set(meta.jobId, []);
			grouped.get(meta.jobId)!.push({ meta, result });
		}
		const records = new Map<string, Record<string, any>>();
		for (const name of entries(jobsRoot).filter((name) => name.endsWith(".json"))) {
			const record = read(join(jobsRoot, name));
			if (record.schemaVersion === 1 && typeof record.id === "string") records.set(record.id, record);
		}
		for (const id of new Set([...records.keys(), ...grouped.keys()])) {
			const existing = jobs.get(id);
			const record = records.get(id),
				runs = grouped.get(id) ?? [];
			const terminal = record && !["running", "awaiting"].includes(record.status);
			const ownedInMemory = !!existing?.abort;
			const job = recoveredJob({
				id,
				record,
				runs,
				status: recoveredJobStatus(record, runs, host, terminal, ownedInMemory),
				scopeCwd,
			});
			if (!job) continue;
			// 内存里已有的 job（detach 天生带 abort）**就地更新状态**，不替换对象：
			// 替换会丢掉 batch 状态与控制器，而恢复对象里的 results 是空的。
			//
			// 原来这里是 `if (existing?.abort) continue` —— 状态从此不再同步。实测后果：
			// 问答已回答、run 早已 failed，`codex_job` 仍显示「awaiting 1251s」。
			if (existing?.abort) {
				existing.status = job.status;
				existing.finishedAt = job.finishedAt ?? existing.finishedAt;
				continue;
			}
			jobs.set(id, job);
		}
	}
	return { save, refresh };
}
export type RunRecovery = ReturnType<typeof createRunRecovery>;

export function latestRunDir(): string | undefined {
	try {
		return readdirSync(RUNS_DIR)
			.map((d) => ({ d, t: statSync(join(RUNS_DIR, d)).mtimeMs }))
			.filter((x) => statSync(join(RUNS_DIR, x.d)).isDirectory())
			.sort((a, b) => b.t - a.t)[0]?.d;
	} catch {
		return undefined;
	}
}

export function pruneRuns(
	pruneWorktrees: (cwd: string, worktree: string) => void,
	log?: (msg: string) => void,
): { removed: number; bytes: number } {
	if (!existsSync(RUNS_DIR)) return { removed: 0, bytes: 0 };
	let dirs: { path: string; mtime: number; size: number }[] = [];
	try {
		dirs = (readdirSync(RUNS_DIR, { withFileTypes: true }) as any[])
			.filter((e: any) => e.isDirectory())
			.map((e: any) => {
				const p = join(RUNS_DIR, e.name);
				let mtime = 0;
				try {
					mtime = statSync(p).mtimeMs;
				} catch {
					/* ignore */
				}
				return { path: p, mtime, size: dirSize(p) };
			})
			.sort((a, b) => b.mtime - a.mtime);
	} catch {
		return { removed: 0, bytes: 0 };
	}

	const cutoff = Date.now() - KEEP_DAYS * 86400_000;
	let removed = 0;
	let total = dirs.reduce((a, b) => a + b.size, 0);
	const dropped: string[] = [];

	// Shared admission means another Pi may still own a run past the local retention limit.
	const preserveActiveRuns = loadAgentsConfig().sharedLeases === true;
	dirs.forEach((d, i) => {
		if (d.mtime >= cutoff && i < KEEP_RUNS && total <= MAX_TOTAL_BYTES) return;
		try {
			const meta = JSON.parse(readFileSync(join(d.path, "meta.json"), "utf8"));
			// Published lease metadata remains authoritative if the config was switched off mid-run.
			if ((preserveActiveRuns || meta.leaseId) && ["running", "enqueued", "awaiting"].includes(meta.status)) return;
		} catch {
			/* Preserve the existing cleanup policy for unreadable historical runs. */
		}
		dropped.push(d.path);
		total -= d.size;
		removed++;
	});
	for (const p of dropped) {
		// 先拆掉可能存在的隔离 worktree（否则 git 侧留孤儿条目）
		try {
			const meta = JSON.parse(readFileSync(join(p, "meta.json"), "utf8"));
			if (meta?.worktree && meta?.cwd) pruneWorktrees(meta.cwd, meta.worktree);
		} catch {
			/* ignore */
		}
		try {
			rmSync(p, { recursive: true, force: true });
		} catch {
			/* ignore */
		}
	}
	if (removed && log) log(`清理了 ${removed} 个旧 run（剩余 ${dirs.length - removed} 个）`);
	return { removed, bytes: total };
}
