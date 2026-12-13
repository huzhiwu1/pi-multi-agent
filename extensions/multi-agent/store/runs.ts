import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join } from "node:path";
import { AGENT_DIR, KEEP_DAYS, KEEP_RUNS, MAX_TOTAL_BYTES, RUNS_DIR } from "../core/config.js";
import { dirSize } from "../core/shell.js";
import { atomicJson, identityAlive, processStart, type ProcessIdentity } from "../core/sys.js";
import type { Job, RunResult, Status } from "../core/types.js";
import { recoveredJob } from "./job-record.js";
import { loadJobSnapshots } from "./job-snapshots.js";
import { loadJournalRuns, presenceKeysFor, readLiveness, type LiveState } from "./run-liveness.js";
import { readReceipt } from "./receipt.js";
import type { JournalRun } from "../orchestration/journal.js";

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

type RecoveredRun = { result: RunResult; cwd?: string; startedAt?: number };

/** 回执里的 startedAt 是 ISO 字符串；解析不了就当没有（不许用 NaN/0 冒充时间）。 */
function startedAtOf(iso: string | undefined): number | undefined {
	if (!iso) return undefined;
	const at = Date.parse(iso);
	return Number.isFinite(at) ? at : undefined;
}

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
	// run 级状态只读投影结果（refresh 里已把三态判活折成 RunResult.status），不再读 meta.status：
	// meta 正在退役，回写已删除，读它只会让"unknown 不回写"退化成僵尸 running（评审 F9）。
	const running = runs.some(({ result }) => result.status === "running");
	const recordAlive =
		record?.hostname === host ? identityAlive({ pid: record.ownerPid, processStart: record.ownerStart } as ProcessIdentity) : undefined;
	return terminal
		? record!.status
		: running || (record?.status === "running" && recordAlive !== false)
			? "running"
			: runs.some(({ result }) => result.status === "orphaned") || record?.status === "running"
				? "orphaned"
				: runs.some(({ result }) => result.status === "awaiting")
					? "awaiting"
					: runs.every(({ result }) => result.status === "completed")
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
 *
 * `journalRuns` 可注入（测试用）：默认从编排日志全量折叠，那是 run 归属与终态的真源。
 */
export function createRunRecovery(
	root = RUNS_DIR,
	jobsRoot = join(AGENT_DIR, "codex-jobs"),
	scopeCwd: string = process.cwd(),
	journalRuns?: Map<string, JournalRun>,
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
	/** 作业快照查询（Pi 重启后判活仍可用）：判活第 3 条判据的磁盘侧证据。 */
	const jobFromDisk = (jobId: string): { status?: Job["status"]; ownerPid?: number } | undefined => {
		try {
			const snapshot = loadJobSnapshots(jobsRoot).jobs.find((item) => item.id === jobId);
			return snapshot ? { status: snapshot.status, ownerPid: snapshot.ownerPid } : undefined;
		} catch {
			return undefined;
		}
	};
	/** attempt.json 里的 jobId（A1 写入）：日志还没有 settled 事实时，归属只能从这里拿。 */
	const attemptJobId = (dir: string): string | undefined => {
		try {
			const parsed = JSON.parse(readFileSync(join(dir, "attempt.json"), "utf8")) as { jobId?: unknown };
			return typeof parsed?.jobId === "string" ? parsed.jobId : undefined;
		} catch {
			return undefined;
		}
	};
	/**
	 * 三态判活 → RunResult.status 的读时投影（spec §3）。
	 *
	 * 为什么不在盘上回写：orphaned 可投影，写回就是新增写者与覆盖风险；
	 * unknown 不投影成死——没证据说它结束了，宁可显示 running，也不许清理路径误删。
	 */
	const projectStatus = (state: LiveState, dir: string, journalRun?: JournalRun): Status => {
		if (state === "alive") return "running";
		if (state === "terminal")
			// 终态事实来自 settled 日志；只有 attempt.done 的老 run 查不到具体 status，
			// 统一按 completed 展示（meta 已不是状态真源，不再回读）。
			return (journalRun?.status as Status | undefined) ?? "completed";
		// unknown：新鲜目录显示 running；超过保留期才投影 orphaned（读时投影，不落盘）。
		try {
			if (statSync(dir).mtimeMs < Date.now() - KEEP_DAYS * 86400_000) return "orphaned";
		} catch {
			/* 目录消失就当新鲜——上层分组自然跳过 */
		}
		return "running";
	};
	function refresh(jobs: Map<string, Job>) {
		const journalMap = journalRuns ?? loadJournalRuns();
		const grouped = new Map<string, RecoveredRun[]>();
		for (const id of entries(root)) {
			const dir = join(root, id);
			const journalRun = journalMap.get(id);
			// 归属真源：settled 日志 → attempt.json（派发期）。meta.jobId 退场。
			const jobId = journalRun?.jobId ?? attemptJobId(dir);
			if (!jobId) continue;
			const verdict = readLiveness(dir, jobs, journalMap, jobFromDisk);
			// 执行证据来自回执（C1）：meta.json 只剩写端，读它就是半迁移。
			// 老 run 没有 evidence 块 → 空证据；不许拿默认值冒充"当时记了零用量"。
			const receipt = readReceipt(dir);
			const evidence = receipt?.evidence ?? {};
			const result = {
				exitCode: receipt?.exitCode ?? null,
				durationMs: receipt?.durationMs ?? 0,
				usage: evidence.usage ?? { input: 0, cached: 0, output: 0, reasoning: 0 },
				commands: (receipt?.commands ?? []).map((item) => ({ command: item.command, exitCode: item.exitCode })),
				messages: [],
				lastMessage: evidence.lastMessage ?? "",
				truncated: evidence.truncated ?? false,
				...(evidence.credits !== undefined ? { credits: evidence.credits } : {}),
				...(evidence.turns !== undefined ? { turns: evidence.turns } : {}),
				...(evidence.integrity ? { integrity: evidence.integrity } : {}),
				...(receipt?.agent ? { agent: receipt.agent } : {}),
				...(receipt?.profile ? { profile: receipt.profile } : {}),
				...(receipt?.transport ? { transport: receipt.transport } : {}),
				status: projectStatus(verdict.state, dir, journalRun),
				id,
				name: evidence.name ?? journalRun?.name ?? id,
				runDir: dir,
			} as RunResult;
			if (!grouped.has(jobId)) grouped.set(jobId, []);
			grouped.get(jobId)!.push({ result, cwd: journalRun?.cwd, startedAt: startedAtOf(receipt?.startedAt) });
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

/**
 * 清理旧 run。删除候选（超保留期 / 超 KEEP_RUNS / 超 MAX_TOTAL_BYTES）必须过三重 OR 豁免
 * （alive / unknown / 在场标记，spec §5）：任何一条命中就保留，宁可留垃圾不可误删。
 *
 * 不可逆操作的两道闸（§5.1）：
 * 1. 每个候选写一行 `orchestration/cleanup.jsonl` 判据快照（kept 也记，否则无法复核保护是否生效）；
 * 2. `rm` 前重读 attempt.json 比对 attemptId（判活与删除之间可能被 resume，TOCTOU）。
 *
 * `unknown` 永不 rm：最后证据超过 2×KEEP_DAYS 只 rename 进 `codex-runs-quarantine/`
 * （原子、可逆、退出配额统计），真删只由人看清单执行。
 */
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
	const quarantineCutoff = Date.now() - 2 * KEEP_DAYS * 86400_000;
	// 一次性排障开关（spec §5）：只打印不删除。默认仍真删，不新增常驻配置。
	const planOnly = process.env.PI_MULTI_AGENT_CLEANUP === "plan";
	const journalMap = loadJournalRuns();
	const readAttempt = (dir: string) => {
		try {
			const parsed = JSON.parse(readFileSync(join(dir, "attempt.json"), "utf8")) as {
				attemptId?: unknown;
				status?: unknown;
				startedAt?: unknown;
			};
			return {
				attemptId: typeof parsed?.attemptId === "string" ? parsed.attemptId : undefined,
				status: typeof parsed?.status === "string" ? parsed.status : undefined,
				startedAt: typeof parsed?.startedAt === "number" ? parsed.startedAt : undefined,
			};
		} catch {
			return { attemptId: undefined, status: undefined, startedAt: undefined };
		}
	};
	const jobFromDisk = (jobId: string): { status?: Job["status"]; ownerPid?: number } | undefined => {
		try {
			const snapshot = loadJobSnapshots(join(AGENT_DIR, "codex-jobs")).jobs.find((item) => item.id === jobId);
			return snapshot ? { status: snapshot.status, ownerPid: snapshot.ownerPid } : undefined;
		} catch {
			return undefined;
		}
	};
	const cleanupLog = join(AGENT_DIR, "orchestration", "cleanup.jsonl");
	const record = (entry: Record<string, unknown>) => {
		// plan 模式也要可见：只打印；正常模式落盘，写不进只 warn（清理本身不能因审计失败而停）。
		if (planOnly) {
			log?.(`[cleanup-plan] ${JSON.stringify(entry)}`);
			return;
		}
		try {
			mkdirSync(join(AGENT_DIR, "orchestration"), { recursive: true });
			appendFileSync(cleanupLog, `${JSON.stringify(entry)}\n`);
		} catch (error) {
			log?.(`cleanup.jsonl 写入失败：${String(error)}`);
		}
	};
	let removed = 0;
	let total = dirs.reduce((a, b) => a + b.size, 0);
	dirs.forEach((d, i) => {
		// 候选 = 超保留期 **或** 溢出（KEEP_RUNS / MAX_TOTAL_BYTES）。候选只是候选，删除仍要过豁免。
		const candidate = d.mtime < cutoff || i >= KEEP_RUNS || total > MAX_TOTAL_BYTES;
		const id = basename(d.path);
		const journalRun = journalMap.get(id);
		const attempt = readAttempt(d.path);
		const verdict = readLiveness(d.path, undefined, journalMap, jobFromDisk);
		const lastEvidenceAt = Math.max(attempt.startedAt ?? 0, journalRun?.lastAt ?? 0, d.mtime);
		const snapshot: Record<string, unknown> = {
			at: Date.now(),
			host: hostname(),
			ver: 1,
			runId: id,
			path: d.path,
			bytes: d.size,
			verdict: {
				state: verdict.state,
				rule: verdict.reason,
				attempt: attempt.status,
				journalPhase: journalRun?.phase,
				presenceKeys: presenceKeysFor(id),
				lastEvidenceAt,
				cutoff,
			},
		};
		if (!candidate) return;
		// 三重 OR 豁免（§5）：alive → 保留；unknown → 保留（或超 2×KEEP_DAYS 进隔离区）；
		// 在场标记已折进判活（presence → alive）。
		if (verdict.state === "alive") {
			record({ ...snapshot, action: "kept" });
			return;
		}
		if (verdict.state === "unknown") {
			if (lastEvidenceAt < quarantineCutoff) {
				// kill -9 的产物恰是 unknown：自动路径永不 rm，只 rename 进隔离区（原子、可逆、退出配额统计）。
				if (!planOnly) {
					try {
						const quarantine = join(AGENT_DIR, "codex-runs-quarantine");
						mkdirSync(quarantine, { recursive: true });
						renameSync(d.path, join(quarantine, id));
					} catch (error) {
						record({ ...snapshot, action: "kept", quarantineError: String(error) });
						return;
					}
				}
				total -= d.size;
				removed++;
				record({ ...snapshot, action: "quarantine", worktreePrune: false });
				return;
			}
			record({ ...snapshot, action: "kept" });
			return;
		}
		// terminal：可删。rm 前二次判活（TOCTOU）：判活与删除之间可能被 resume，
		// attemptId 变了就说明有新一轮在写，跳过。
		if (readAttempt(d.path).attemptId !== attempt.attemptId) {
			record({ ...snapshot, action: "kept", rule: `${verdict.reason}+attempt-changed` });
			return;
		}
		// 拆 worktree 只信 settled 日志的 worktree/cwd；缺失不猜（今天 meta 缺失也跳过）。
		let worktreePrune = false;
		if (journalRun?.worktree && journalRun?.cwd) {
			pruneWorktrees(journalRun.cwd, journalRun.worktree);
			worktreePrune = true;
		} else {
			log?.(`run ${id} worktree 未拆，可能需要手动 git worktree prune`);
		}
		if (!planOnly) {
			try {
				rmSync(d.path, { recursive: true, force: true });
			} catch (error) {
				record({ ...snapshot, action: "kept", rmError: String(error) });
				return;
			}
		}
		total -= d.size;
		removed++;
		record({ ...snapshot, action: "removed", worktreePrune });
	});
	if (removed && log) log(`清理了 ${removed} 个旧 run（剩余 ${dirs.length - removed} 个）`);
	return { removed, bytes: total };
}
