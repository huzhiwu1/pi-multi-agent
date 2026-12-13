import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { identityAlive, processStart } from "../core/sys.js";
import type { Job } from "../core/types.js";
import { syntheticFailure } from "../core/report-result.js";

/** 把快照里的摘要还原成可展示的结果条目（只保留指针，不含报告正文）。 */
function revivedResult(entry: SnapshotResult): Job["results"][number] {
	return {
		id: entry.id,
		name: entry.name,
		status: entry.status as Job["results"][number]["status"],
		...(entry.runDir ? { runDir: entry.runDir } : {}),
		...(entry.threadId ? { threadId: entry.threadId } : {}),
		...(typeof entry.durationMs === "number" ? { durationMs: entry.durationMs } : {}),
	} as Job["results"][number];
}

// The disk index lets job listings survive the owning Pi process.
// Results stay in the run directory so listing jobs remains a bounded read.
export interface JobSnapshotLoad {
	jobs: Job[];
	skipped: number;
}
export let jobSnapshotWriteFailures = 0;
export const JOB_SNAPSHOT_LIST_LIMIT = 20;

/**
 * 快照里带上"已完成任务"的摘要。
 *
 * 为什么：老实现只在**终态**写 results，owner Pi 中途死掉时快照里没有任何结果，
 * 恢复时只能合成一条「无终态结果」——用户看到"零产出"（实测三次，其中一次三个任务全部丢失）。
 * 现在每个任务结算就落一条摘要（只存指针与状态，不存正文），恢复页至少能告诉人
 * "哪几个做完了、产物在哪个 run 目录"。
 */
const MAX_SNAPSHOT_RESULTS = 32;

function summarizeResults(results: readonly Job["results"][number][]): SnapshotResult[] {
	return results.slice(0, MAX_SNAPSHOT_RESULTS).map((result) => ({
		id: result.id,
		name: result.name,
		status: result.status,
		...(result.runDir ? { runDir: result.runDir } : {}),
		...(result.threadId ? { threadId: result.threadId } : {}),
		...(typeof result.durationMs === "number" ? { durationMs: result.durationMs } : {}),
	}));
}

export interface SnapshotResult {
	id: string;
	name: string;
	status: string;
	runDir?: string;
	threadId?: string;
	durationMs?: number;
}

export function persistJobSnapshot(root: string, job: Job, runDirs: string[] = job.runDirs ?? []): void {
	try {
		mkdirSync(root, { recursive: true });
		const record = {
			schemaVersion: 1,
			id: job.id,
			label: job.label,
			status: job.status,
			startedAt: job.startedAt,
			...(job.finishedAt === undefined ? {} : { finishedAt: job.finishedAt }),
			...(job.reason ? { reason: job.reason } : {}),
			ownerPid: process.pid,
			ownerStart: processStart(process.pid) ?? "",
			hostname: hostname(),
			runDirs,
			...(job.cwd ? { cwd: job.cwd } : {}),
			// 已完成/已结算的任务：orphan 时靠它告诉人"做完的是什么"
			...(job.results.length ? { results: summarizeResults(job.results) } : {}),
		};
		const path = join(root, `${job.id}.json`),
			tmp = `${path}.tmp`;
		// Readers may list from another process while the owner updates a job.
		writeFileSync(tmp, JSON.stringify(record));
		renameSync(tmp, path);
		const keepDays = Number(process.env.PI_CODEX_JOB_KEEP_DAYS ?? 14);
		if (keepDays > 0 && Number.isFinite(keepDays)) {
			const cutoff = Date.now() - keepDays * 86400_000;
			try {
				for (const name of readdirSync(root).filter((entry) => entry.endsWith(".json"))) {
					try {
						if (statSync(join(root, name)).mtimeMs < cutoff) unlinkSync(join(root, name));
					} catch {
						jobSnapshotWriteFailures++;
					}
				}
			} catch {
				jobSnapshotWriteFailures++;
			}
		}
	} catch {
		jobSnapshotWriteFailures++; /* Disk persistence must never interrupt the in-memory job path. */
	}
}

/**
 * 读单个作业快照的磁盘状态。用处：内存里的 `state.jobs` 是启动那一刻的快照，
 * 如果那个作业后来已经终态（或被别的进程判为孤立），内存会一直显示"在跑/在收尾"。
 * 每次渲染核对一次磁盘（文件很小），让 footer 相信**证据**而不是相信记忆。
 */
export function readJobSnapshotStatus(root: string, jobId: string): string | undefined {
	try {
		const record = JSON.parse(readFileSync(join(root, `${jobId}.json`), "utf8")) as { status?: string };
		return typeof record.status === "string" ? record.status : undefined;
	} catch {
		return undefined;
	}
}

export function loadJobSnapshots(root: string, options: { liveIds?: ReadonlySet<string> } = {}): JobSnapshotLoad {
	const jobs: Job[] = [];
	let skipped = 0;
	let names: string[];
	try {
		names = readdirSync(root).filter((name) => name.endsWith(".json"));
	} catch {
		return { jobs, skipped };
	}
	for (const name of names) {
		try {
			const r = JSON.parse(readFileSync(join(root, name), "utf8"));
			if (r?.schemaVersion !== 1 || typeof r.id !== "string" || typeof r.label !== "string" || typeof r.startedAt !== "number")
				throw new Error("invalid snapshot");
			const validStatuses: Job["status"][] = ["orphaned", "running", "done", "failed", "awaiting"];
			if (!validStatuses.includes(r.status)) throw new Error("invalid snapshot status");
			let status = r.status as Job["status"];
			// 本进程自己写下的 running 快照，但内存里已经没有这个作业 → 不可能还在跑。
			// 这只发生在**会话重载**（/reload）之后：内存态丢了，磁盘快照仍写着 running，
			// 于是 /codex jobs 会长期显示"12 小时前还在跑"的僵尸作业，让我误判还有活在收尾。
			// 判据要求同时满足"owner 是本进程"与"内存没有它"，不会误伤别的 Pi 实例。
			if (
				status === "running" &&
				r.ownerPid === process.pid &&
				options.liveIds &&
				!options.liveIds.has(r.id) &&
				identityAlive({ pid: r.ownerPid, processStart: r.ownerStart }) !== false
			)
				status = "orphaned";
			// Only a definitive local identity mismatch is enough to mark a run orphaned.
			if (
				status === "running" &&
				r.hostname === hostname() &&
				identityAlive({ pid: r.ownerPid, processStart: r.ownerStart }) === false
			)
				status = "orphaned";
			// 判定为孤立时立刻回写：否则每次启动都重新判一遍，而**运行中的 Pi 用的是启动时加载的快照**，
			// 期间 footer 会一直把它当"在跑"（用户看到的"没有 agent 在跑但还有 1 个作业在收尾"）。
			if (status !== r.status) {
				try {
					writeFileSync(join(root, name), JSON.stringify({ ...r, status, finishedAt: r.finishedAt ?? Date.now() }, null, 2));
				} catch {
					/* 回写失败不影响本次判定 */
				}
			}
			// 孤立作业也必须有结果：否则 /codex jobs 里是一条"失败但什么都没有"的记录，
			// 用户只能看到"还在跑/在收尾"这类没有内容的状态。
			// 孤立作业优先还原"已完成的部分"；一条都没有时才合成失败结果。
			const saved = Array.isArray(r.results) ? (r.results as SnapshotResult[]).filter((entry) => entry && entry.id) : [];
			const results =
				status !== "orphaned"
					? []
					: saved.length
						? [
								...saved.map((entry) => revivedResult(entry)),
								syntheticFailure(
									r.label,
									`owner Pi 进程(${r.ownerPid ?? "?"})已退出；已完成 ${saved.length} 个任务（上面那些），其余未完成`,
								),
							]
						: [syntheticFailure(r.label, `owner Pi 进程(${r.ownerPid ?? "?"})已退出，作业中断；无终态结果（重启或强杀导致）`)];
			jobs.push({
				id: r.id,
				label: r.label,
				status,
				startedAt: r.startedAt,
				...(typeof r.finishedAt === "number" ? { finishedAt: r.finishedAt } : {}),
				...(typeof r.reason === "string" ? { reason: r.reason } : {}),
				// cwd 必须带出来：/codex jobs 靠它区分"本目录/别的目录"，丢了就显示"目录未知"
				...(typeof r.cwd === "string" && r.cwd ? { cwd: r.cwd } : {}),
				// owner 字段同样带出：恢复出来的作业要能回答"这个主人还活着吗"
				...(typeof r.ownerPid === "number" ? { ownerPid: r.ownerPid } : {}),
				...(typeof r.ownerStart === "string" ? { ownerStart: r.ownerStart } : {}),
				results,
				runDirs: Array.isArray(r.runDirs) ? r.runDirs.filter((d: unknown) => typeof d === "string") : [],
			});
		} catch {
			skipped++;
		}
	}
	return { jobs, skipped };
}

/**
 * 把超过 `olderThanMs` 的终态快照挪到 `archive/` 子目录。
 *
 * 为什么按目录挪而不是删除：`/codex jobs` 的价值一半在"事后回看"，
 * 直接删会让人查不到历史；但全留在列表里又会把最近的任务挤到看不见。
 * 只在**终态**（done/failed/cancelled）上做，运行中的绝不动。
 */
export function archiveStaleJobs(root: string, olderThanMs = 24 * 60 * 60_000, now = Date.now()): number {
	const archive = join(root, "archive");
	let moved = 0;
	let names: string[] = [];
	try {
		names = readdirSync(root);
	} catch {
		return 0;
	}
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const path = join(root, name);
		try {
			const record = JSON.parse(readFileSync(path, "utf8")) as { status?: string; startedAt?: number; finishedAt?: number };
			const ended = record.finishedAt ?? record.startedAt ?? 0;
			if (!["done", "failed", "cancelled"].includes(String(record.status))) continue;
			if (now - ended < olderThanMs) continue;
			mkdirSync(archive, { recursive: true });
			renameSync(path, join(archive, name));
			moved++;
		} catch {
			/* 损坏或正在写：这一轮跳过，下次再归档 */
		}
	}
	return moved;
}
