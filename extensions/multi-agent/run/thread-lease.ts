/**
 * Serializes app-server writers for one Codex thread across Pi processes.
 * The lease is only a fencing record: transport connections still own protocol I/O,
 * while orchestration decides when a run is terminal and releases the record.
 * Live owners are never displaced; a confirmed dead local owner can be reclaimed.
 */
import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { AGENT_DIR } from "../core/config.js";
import { atomicJson, processAlive } from "./leases.js";

export interface ThreadLease {
	threadId: string;
	attemptId: string;
	pid: number;
	hostname: string;
	startedAt: number;
}

const leasePath = (root: string, threadId: string) => join(root, `${encodeURIComponent(threadId)}.json`);

function readLease(path: string): ThreadLease | undefined {
	try {
		const value: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!value || typeof value !== "object") return undefined;
		const lease = value as Partial<ThreadLease>;
		if (
			typeof lease.threadId !== "string" ||
			typeof lease.attemptId !== "string" ||
			!Number.isInteger(lease.pid) ||
			typeof lease.hostname !== "string" ||
			typeof lease.startedAt !== "number"
		)
			return undefined;
		return lease as ThreadLease;
	} catch {
		return undefined;
	}
}

function ownerAlive(lease: ThreadLease): boolean {
	// A remote PID cannot be probed locally. Treating it as dead would let two machines
	// release each other's daemon writer, so only a confirmed dead local PID is stale.
	return lease.hostname !== hostname() || processAlive(lease.pid) !== false;
}

function claimLock(path: string): boolean {
	try {
		const fd = openSync(path, "wx", 0o600);
		try {
			writeFileSync(fd, JSON.stringify({ pid: process.pid, hostname: hostname() }));
		} finally {
			closeSync(fd);
		}
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		try {
			const owner = JSON.parse(readFileSync(path, "utf8")) as { pid?: number; hostname?: string };
			// A process can die between creating its lock and writing the lease. Reclaim only
			// that confirmed case; an unreadable or remote lock remains conservative.
			if (owner.hostname === hostname() && processAlive(owner.pid) === false) unlinkSync(path);
		} catch (cleanupError) {
			if ((cleanupError as NodeJS.ErrnoException).code !== "ENOENT") return false;
		}
		return false;
	}
}

function withLock<T>(path: string, action: () => T): T | undefined {
	if (!claimLock(path)) return undefined;
	try {
		return action();
	} finally {
		try {
			unlinkSync(path);
		} catch {
			// 清理失败宁可留下保守锁，也不能覆盖 action 已返回或抛出的原始结果。
		}
	}
}

/** Returns the current holder only while it is alive (or cannot safely be proven dead). */
export function threadLeaseHolder(threadId: string, root = join(AGENT_DIR, "thread-leases")): ThreadLease | undefined {
	const lease = readLease(leasePath(root, threadId));
	return lease && ownerAlive(lease) ? lease : undefined;
}

/** Acquire is idempotent for one attempt and refuses a different live attempt. */
export function acquireThreadLease(
	request: { threadId: string; attemptId: string; runDir?: string },
	root = join(AGENT_DIR, "thread-leases"),
): ThreadLease | undefined {
	const path = leasePath(root, request.threadId);
	mkdirSync(root, { recursive: true, mode: 0o700 });
	return withLock(`${path}.lock`, () => {
		const current = threadLeaseHolder(request.threadId, root);
		if (current) return current.attemptId === request.attemptId ? current : undefined;
		const lease: ThreadLease = {
			threadId: request.threadId,
			attemptId: request.attemptId,
			pid: process.pid,
			hostname: hostname(),
			startedAt: Date.now(),
		};
		atomicJson(path, lease);
		return lease;
	});
}

/** The attempt token prevents a delayed finalizer from deleting its successor's lease. */
export function releaseThreadLease(threadId: string, attemptId: string, root = join(AGENT_DIR, "thread-leases")): void {
	const path = leasePath(root, threadId);
	withLock(`${path}.lock`, () => {
		if (readLease(path)?.attemptId !== attemptId) return;
		try {
			unlinkSync(path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	});
}
