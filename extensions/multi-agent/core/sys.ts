/**
 * 租约与恢复共用进程身份、持久写入和仓库作用域约定。
 * IO 原语留在同一层，调用方负责决定失联时能否回收资源。
 * 不确定的探测结果必须保留给上层，避免误判仍存活的所有者。
 */
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, fsyncSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

export interface ProcessIdentity {
	pid: number;
	processStart: string;
}
/**
 * 按进程组发信号，但**先验证组长身份**。
 *
 * 为什么必须验证：`kill(-pgid)` 只认数字。组长退出后 pgid 会被内核回收，
 * 一旦被别的进程组（可能就是终端自己的 shell 组）复用，我们这条迟到的 `-pgid` 就打到了别人身上——
 * 表现为"并行派发几次之后，用户的终端自己关了"，而我们的进程还活着（实测症状）。
 *
 * 取舍：组长身份不一致时**宁可不杀**。残留的子孙进程会随着管道关闭自行退出；
 * 而误杀别的进程组是不可恢复的事故——两者不对称，选保守的。
 */
export function signalProcessGroupVerified(pgid: number, signal: NodeJS.Signals, leaderStart: string): boolean {
	// 最后一道护栏：绝不向"本进程所在的组"发信号。
	// 子进程若没有 detached（例如 app-server 的旧 spawn），pgid 计算一旦出错，
	// kill(-pgid) 打中的就是终端自己那一组——用户看到的是"终端被关掉"，不可恢复。
	// Node 没有 process.getpgrp()：从 /proc/self/stat 读第 5 个字段（pgrp）
	try {
		const stat = readFileSync("/proc/self/stat", "utf8");
		const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		if (Number(fields[2]) === pgid) return false;
	} catch {
		/* 非 Linux 或读不到就继续走身份校验 */
	}
	if (processStart(pgid) !== leaderStart) return false;
	try {
		process.kill(-pgid, signal);
		return true;
	} catch {
		return false;
	}
}

export function processAlive(pid: unknown): boolean | undefined {
	if (!Number.isInteger(pid) || Number(pid) <= 0) return undefined;
	try {
		process.kill(Number(pid), 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return code === "ESRCH" ? false : code === "EPERM" ? true : undefined;
	}
}
/**
 * 进程启动标识的短期缓存。
 *
 * 为什么需要：共享租约的准入队列每 ~100ms 就会问一次"owner 还活着吗"，
 * 而 `ps` 是同步子进程——不缓存等于每 100ms 阻塞一次事件循环（实测单次可达数十毫秒）。
 * 只缓存**成功**的结果并设 TTL：pid 被复用的情况由启动时间本身区分；
 * 查不到（进程已死/无权限）不缓存，否则会把"已退出"记成"还活着"。
 */
/**
 * 有界写入：TTL 只管"读到的值是否还新鲜"，不管"键还会不会被访问"。
 *
 * 没有容量上限时，过期的条目永远留在 Map 里——pid 会复用、cwd 会新增，
 * 一个长会话下来这张表只增不减（Pi 的 AGENTS.md 明确禁止模块级强缓存，
 * 就是这条）。上限按 FIFO 淘汰：对 TTL 缓存而言"最久未写入"足够近似
 * "最久未使用"，而精确 LRU 的 bookkeeping 比它省下的内存更贵。
 */
const CACHE_LIMIT = 256;
/**
 * 导出给别的模块复用的同一套有界写入：上限**固定**（不开放 limit 参数）。
 *
 * 为什么不开放上限：调用方一旦能传 1e6，"有界"就退化成注释。各模块自己持有 Map、
 * 这里只借"超限就 FIFO 淘汰"的写法——缓存的所有权仍在使用方。
 */
export function rememberBounded<K, V>(cache: Map<K, V>, key: K, value: V): void {
	cache.set(key, value);
	if (cache.size <= CACHE_LIMIT) return;
	for (const oldest of cache.keys()) {
		cache.delete(oldest);
		if (cache.size <= CACHE_LIMIT) break;
	}
}
const remember: typeof rememberBounded = rememberBounded;
/** 观测用：测试要断言"不会无限长"，而不是去读私有字段。 */
export function cacheSizes(): { start: number; repo: number } {
	return { start: startCache.size, repo: repoCache.size };
}
const startCache = new Map<number, { value: string; at: number }>();
const START_TTL_MS = 30_000;

/** Linux uses boot ID + kernel start ticks; Darwin uses the kernel process start date. */
export function processStart(pid: number, now: () => number = Date.now): string | undefined {
	const hit = startCache.get(pid);
	if (hit && now() - hit.at < START_TTL_MS) return hit.value;
	const value = readProcessStart(pid);
	if (value !== undefined) remember(startCache, pid, { value, at: now() });
	return value;
}

function readProcessStart(pid: number): string | undefined {
	if (processAlive(pid) === false) return undefined;
	try {
		if (process.platform === "linux") {
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
			const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
			if (!/^\d+$/.test(fields[19] ?? "")) return undefined;
			return `${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}:${fields[19]}`;
		}
		const out = spawnSync("ps", ["-p", String(pid), "-o", "lstart="], {
			encoding: "utf8",
			timeout: 2000,
			env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
		});
		return out.status === 0 ? out.stdout.trim() || undefined : undefined;
	} catch {
		return undefined;
	}
}
export function identityAlive(identity: ProcessIdentity, probe = processStart): boolean | undefined {
	if (processAlive(identity.pid) === false) return false;
	const start = probe(identity.pid);
	return start && identity.processStart ? start === identity.processStart : undefined;
}
export function syncDirectory(path: string): void {
	const fd = openSync(path, "r");
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}
export function atomicJson(path: string, value: unknown): void {
	const tmp = `${path}.${randomUUID()}.tmp`;
	try {
		const fd = openSync(tmp, "wx", 0o600);
		try {
			writeFileSync(fd, JSON.stringify(value, null, 2));
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		// 同目录替换并同步父目录，让恢复流程只看到完整的一代文件。
		renameSync(tmp, path);
		syncDirectory(resolve(path, ".."));
	} finally {
		try {
			unlinkSync(tmp);
		} catch {}
	}
}

// 使用 Git 公共目录，使同仓库的 worktree 共享配额与状态。
/**
 * 仓库作用域的短期缓存（键 = 解析后的 cwd）。
 *
 * 同一个 cwd 的 `git-common-dir` 在一次会话里几乎不会变；而它被准入轮询反复调用。
 * 失败也缓存一个很短的 TTL（1s），避免"目录还不是 git 仓库"时每次都等满 2s 超时。
 */
const repoCache = new Map<string, { value: string; at: number }>();
const REPO_TTL_MS = 30_000;
const REPO_FAILURE_TTL_MS = 1_000;

export function repositoryKey(cwd: string, now: () => number = Date.now): string {
	const key = resolve(cwd);
	const hit = repoCache.get(key);
	if (hit && now() - hit.at < REPO_TTL_MS) return hit.value;
	try {
		const value = readRepositoryKey(cwd);
		remember(repoCache, key, { value, at: now() });
		return value;
	} catch (error) {
		// 失败不写入长缓存；用一个短 TTL 占位，避免连等超时，但允许仓库随后被创建
		remember(repoCache, key, { value: key, at: now() + REPO_TTL_MS - REPO_FAILURE_TTL_MS });
		throw error;
	}
}

function readRepositoryKey(cwd: string): string {
	const git = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
		cwd,
		encoding: "utf8",
		timeout: 2000,
		env: { ...process.env, LC_ALL: "C" },
	});
	if (git.error) throw new Error(`Cannot determine shared repository scope: git 启动失败（${git.error.message}）`);
	if (git.status !== 0 && !/not a git repository/i.test(git.stderr ?? "")) {
		// 只写一句"无法确定作用域"会让超时/权限/损坏仓库看起来一样；把退出码与 stderr 尾部带上。
		const detail = (git.stderr ?? "").trim().split("\n").slice(-2).join(" ");
		throw new Error(`Cannot determine shared repository scope: git exit ${git.status}${detail ? ` — ${detail}` : ""}`);
	}
	return realpathSync(git.status === 0 ? git.stdout.trim() : cwd);
}
