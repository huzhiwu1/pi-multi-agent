import { recoveredJob } from "./job-record.js";
import {
	closeSync,
	constants,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { AGENT_DIR, KEEP_DAYS, KEEP_RUNS, MAX_TOTAL_BYTES, RUNS_DIR, THREADS_FILE, WORKTREE_DIR } from "../core/config.js";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { dirSize, isGitRepo, sh } from "../core/shell.js";
import type { Job, ReportArtifact, RunResult, SpawnArgs, ThreadRecord } from "../core/types.js";
import { spawnSync } from "node:child_process";
import { hostname } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import type { MergeReceipt } from "../core/types.js";
import { atomicJson, identityAlive, processAlive, processStart } from "../run/leases.js";
import type { Lease, ProcessIdentity, SharedLeases } from "../run/leases.js";

function reportPath(runDir: string, reference: string): string {
	if (!runDir || !reference) throw new Error("Missing report directory/reference");
	const root = resolve(runDir),
		path = resolve(root, reference),
		within = relative(root, path);
	if (lstatSync(root).isSymbolicLink()) throw new Error("Run directory is a symbolic link");
	if (!within || within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within))
		throw new Error("Report path escapes run directory");
	let parent = root;
	for (const component of within.split(sep)) {
		parent = join(parent, component);
		try {
			if (lstatSync(parent).isSymbolicLink()) throw new Error("Report path contains a symbolic link");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	return path;
}

function readReportBytes(runDir: string, reference: string): Buffer {
	const path = reportPath(runDir, reference);
	const within = relative(realpathSync(runDir), realpathSync(path));
	if (!within || within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within) || !statSync(path).isFile())
		throw new Error("Invalid report file");
	const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		return readFileSync(descriptor);
	} finally {
		closeSync(descriptor);
	}
}

/** Explicit corrupt references fail closed rather than falling back to a different report. */
export function readReportArtifact(result: RunResult): string | undefined {
	try {
		const artifact = result.integrity?.artifacts.find((entry) => entry.kind === "report");
		if (artifact) return readVerifiedArtifact(result.runDir, artifact);
		return readReportBytes(result.runDir, result.reportRef || "last.md").toString("utf8");
	} catch {}
}

/** Verify any registered artifact before advertising its local reference. */
export function readVerifiedArtifact(runDir: string, artifact: ReportArtifact): string | undefined {
	try {
		if (!isAbsolute(artifact.path)) return undefined;
		const bytes = readReportBytes(runDir, artifact.path);
		if (bytes.length !== artifact.bytes || createHash("sha256").update(bytes).digest("hex") !== artifact.sha256) return undefined;
		return bytes.toString("utf8");
	} catch {}
}

/** Publish only a byte-for-byte verified file; callers register it after this returns. */
export function writeReportArtifact(
	runDir: string,
	kind: ReportArtifact["kind"],
	file: string,
	text: string,
	complete: boolean,
	preserveExisting = false,
): ReportArtifact {
	const path = reportPath(runDir, file),
		staging = `${path}.${randomUUID()}.tmp`;
	const bytes = Buffer.from(text, "utf8");
	try {
		if (!preserveExisting) {
			writeFileSync(staging, bytes, { flag: "wx", mode: 0o600, flush: true });
			renameSync(staging, path);
		}
		if (!readReportBytes(runDir, path).equals(bytes)) throw new Error("Report artifact verification failed");
		return {
			kind,
			path,
			mediaType: file.endsWith(".json") ? "application/json" : "text/markdown",
			bytes: bytes.length,
			sha256: createHash("sha256").update(bytes).digest("hex"),
			complete,
		};
	} finally {
		rmSync(staging, { force: true });
	}
}

/** A receipt is evidence of a verified apply, never inferred from runner success. */
export function readMergeReceipt(runDir: string): MergeReceipt | undefined {
	try {
		const r = JSON.parse(readFileSync(join(runDir, "merge.json"), "utf8"));
		if (
			r?.schemaVersion === 1 &&
			r.runId === runDir.split(/[\\/]/).pop() &&
			typeof r.patchHash === "string" &&
			/^[a-f0-9]{64}$/.test(r.patchHash) &&
			typeof r.verifyCommand === "string" &&
			r.verifyCommand.trim() &&
			r.verifyExitCode === 0 &&
			typeof r.mergedAt === "string" &&
			Number.isFinite(Date.parse(r.mergedAt)) &&
			typeof r.baseCommit === "string" &&
			/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(r.baseCommit) &&
			Array.isArray(r.files) &&
			r.files.length &&
			r.files.every((f: unknown) => typeof f === "string" && f.length > 0) &&
			new Set(r.files).size === r.files.length
		)
			return r as MergeReceipt;
	} catch {}
	return undefined;
}

/** Capture patch identity and affected paths before apply/worktree removal. Does not write. */
export function prepareMergeReceipt(
	runDir: string,
	patch: string,
	worktree: string,
	verifyCommand: string,
	verifyExitCode: number | null,
): MergeReceipt {
	if (!verifyCommand.trim() || verifyExitCode !== 0) throw new Error("merge receipt requires successful verification");
	const base = spawnSync("git", ["rev-parse", "HEAD"], { cwd: worktree, encoding: "utf8" });
	const stat = spawnSync("git", ["apply", "--numstat", "-z", patch], { cwd: worktree, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	if (base.status !== 0 || stat.status !== 0) throw new Error("cannot capture merge base/files");
	const parts = stat.stdout.split("\0"),
		files: string[] = [];
	for (let i = 0; i < parts.length; i++) {
		if (!parts[i]) continue;
		const path = parts[i].replace(/^[^\t]*\t[^\t]*\t/, "");
		if (path) files.push(path);
		else files.push(parts[++i], parts[++i]); // rename with separate old/new paths
	}
	if (!files.length || files.some((f) => !f)) throw new Error("merge patch has no files");
	return {
		schemaVersion: 1,
		runId: runDir.split(/[\\/]/).pop()!,
		patchHash: createHash("sha256").update(readFileSync(patch)).digest("hex"),
		verifyCommand,
		verifyExitCode: 0,
		mergedAt: new Date().toISOString(),
		baseCommit: base.stdout.trim(),
		files: [...new Set(files)].sort(),
	};
}

export function writeMergeReceipt(runDir: string, receipt: MergeReceipt): void {
	// One denominator entry per run; repeated merges retain the first verified receipt.
	if (!readMergeReceipt(runDir)) atomicJson(join(runDir, "merge.json"), { ...receipt, mergedAt: new Date().toISOString() });
}

export type MemoryReceiptFile = "memory.json" | "memory-merge.json";

/**
 * 回执双写：run 目录（可追溯 + 人工 cat）与记忆自有目录（抗 run 清理）。
 * run 目录受 KEEP_RUNS/KEEP_DAYS 裁剪，若只存 run 目录，记忆会在第 7 天/第 21 次 run 后集体失效。
 */
export function archiveMemoryReceipt(memoryDir: string, runId: string, file: MemoryReceiptFile, value: unknown) {
	const dir = join(memoryDir, "sources");
	mkdirSync(dir, { recursive: true });
	atomicJson(join(dir, `${runId}-${file}`), value);
}
export function readArchivedMemoryReceipt(memoryDir: string, runId: string, file: MemoryReceiptFile): unknown {
	try {
		return JSON.parse(readFileSync(join(memoryDir, "sources", `${runId}-${file}`), "utf8"));
	} catch {
		return undefined;
	}
}
// 归档优先（run 目录可能已被 prune）；都没有才算缺失。
export function memoryReceipt(memoryDir: string, runDir: string, runId: string, file: MemoryReceiptFile): unknown {
	const archived = readArchivedMemoryReceipt(memoryDir, runId, file);
	if (archived !== undefined) return archived;
	return readMemoryReceipt(runDir, file);
}

export function writeMemoryReceipt(runDir: string, file: MemoryReceiptFile, receipt: unknown): void {
	atomicJson(join(runDir, file), receipt);
}
export function readMemoryReceipt(runDir: string, file: "memory.json" | "memory-merge.json"): unknown {
	try {
		return JSON.parse(readFileSync(join(runDir, file), "utf8"));
	} catch {
		return undefined;
	}
}

export function leaseMeta(lease?: Lease, startedAt?: number): Record<string, unknown> {
	return lease
		? { ownerPid: lease.owner.pid, ownerStart: lease.owner.processStart, hostname: lease.hostname, leaseId: lease.id, startedAt }
		: {};
}
export function writeRunningMeta(a: SpawnArgs, id: string, questions: boolean): void {
	const meta = {
		id,
		name: a.label,
		agent: a.agent,
		profile: a.profileName,
		jobId: a.jobId,
		planOnly: Boolean(a.planOnly),
		configDir: a.configDir,
		status: "running",
		...(questions ? { ownerPid: process.pid, threadId: a.questionTask?.resume } : {}),
		...leaseMeta(a.lease),
		startedAt: Date.now(),
		cwd: a.cwd,
		argv: a.argv.map((x: string) => (x.length > 200 ? `${x.slice(0, 200)}…` : x)),
	};
	const path = join(a.runDir, "meta.json");
	if (a.lease) atomicJson(path, meta);
	else writeFileSync(path, JSON.stringify(meta, null, 2));
}

type RecoveredRun = { meta: Record<string, any>; result: RunResult };
function recoveredJobStatus(
	record: Record<string, any> | undefined,
	runs: RecoveredRun[],
	host: string,
	terminal: boolean | undefined,
): Job["status"] {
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
 * `/codex-jobs` 仍然从磁盘快照读全局列表（管理视角不受影响）。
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
		return processAlive(meta.ownerPid);
	}
	function refresh(jobs: Map<string, Job>) {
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
			const receipt = read(join(dir, "result.json"));
			const result = {
				exitCode: null,
				durationMs: 0,
				usage: { input: 0, cached: 0, output: 0, reasoning: 0 },
				commands: [],
				messages: [],
				lastMessage: "",
				truncated: false,
				...receipt,
				...meta,
				// Retain runner evidence lazily; the empty recovery placeholder proves nothing.
				integrity: meta.integrity ?? receipt.integrity,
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
			if (jobs.get(id)?.abort) continue; // Preserve the live local AbortController and batch state.
			const record = records.get(id),
				runs = grouped.get(id) ?? [];
			const terminal = record && !["running", "awaiting"].includes(record.status);
			const job = recoveredJob({ id, record, runs, status: recoveredJobStatus(record, runs, host, terminal), scopeCwd });
			if (job) jobs.set(id, job);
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

export function pruneRuns(log?: (msg: string) => void): { removed: number; bytes: number } {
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

	dirs.forEach((d, i) => {
		if (process.env.PI_CODEX_SHARED_LEASES === "1") {
			try {
				const meta = JSON.parse(readFileSync(join(d.path, "meta.json"), "utf8"));
				if (["running", "enqueued", "awaiting"].includes(meta.status)) return;
			} catch {
				/* Preserve the existing cleanup policy for unreadable historical runs. */
			}
		}
		const tooOld = d.mtime < cutoff;
		const tooMany = i >= KEEP_RUNS;
		const tooBig = total > MAX_TOTAL_BYTES;
		if (tooOld || tooMany || tooBig) {
			dropped.push(d.path);
			total -= d.size;
			removed++;
		}
	});
	for (const p of dropped) {
		// 先拆掉可能存在的隔离 worktree（否则 git 侧留孤儿条目）
		try {
			const meta = JSON.parse(readFileSync(join(p, "meta.json"), "utf8"));
			if (meta?.worktree && meta?.cwd) sh("git", ["worktree", "remove", "--force", meta.worktree], meta.cwd, 20000);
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

export function loadThreads(): Record<string, ThreadRecord> {
	try {
		const d = JSON.parse(readFileSync(THREADS_FILE, "utf8"));
		return d && typeof d === "object" ? d : {};
	} catch {
		return {};
	}
}

export function saveThreads(t: Record<string, ThreadRecord>): void {
	try {
		mkdirSync(AGENT_DIR, { recursive: true });
		writeFileSync(THREADS_FILE, JSON.stringify(t, null, 2));
	} catch {
		/* 索引写失败不影响派发 */
	}
}

/** 并行写隔离：在 HEAD 上开一棵独立 worktree */
export function createWorktree(repoCwd: string, runId: string): { path?: string; error?: string } {
	if (!isGitRepo(repoCwd)) return { error: "worktree 隔离需要 git 仓库（当前 cwd 不是）" };
	const path = join(WORKTREE_DIR, runId);
	try {
		mkdirSync(WORKTREE_DIR, { recursive: true });
		const out = sh("git", ["worktree", "add", "--detach", path, "HEAD"], repoCwd, 20000);
		if (!existsSync(path)) return { error: `git worktree add 失败：${out.slice(-300)}` };
		return { path };
	} catch (e) {
		return { error: `worktree 创建失败：${e instanceof Error ? e.message : String(e)}` };
	}
}

/** 把 worktree 里的改动导出成补丁（不 commit，不 push） */
export function makePatch(wt: string, runDir: string): { patchPath: string; stat: string } | undefined {
	try {
		sh("git", ["add", "-A"], wt, 20000);
		const r = spawnSync("git", ["diff", "--cached", "--binary"], { cwd: wt, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
		const patch = (r.stdout || "").trim();
		if (!patch) return { patchPath: "", stat: "（无改动）" };
		const patchPath = join(runDir, "changes.patch");
		writeFileSync(patchPath, `${patch}\n`);
		const stat = sh("git", ["diff", "--cached", "--stat"], wt, 20000).split("\n").slice(0, 20).join("\n");
		return { patchPath, stat };
	} catch {
		return undefined;
	}
}

export function updateMeta(runDir: string, extra: Record<string, unknown>): void {
	try {
		const p = join(runDir, "meta.json");
		const cur = JSON.parse(readFileSync(p, "utf8"));
		writeFileSync(p, JSON.stringify({ ...cur, ...extra }, null, 2));
	} catch {
		/* ignore */
	}
}
