import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { AGENT_DIR } from "../core/config.js";
import type { Lease, SharedLeases } from "../core/types.js";

import { atomicJson, identityAlive, processStart, repositoryKey, syncDirectory, type ProcessIdentity } from "../core/sys.js";

// 既有消费者和租约实现共用这些系统原语，保留旧入口可避免各自重写。
export { atomicJson, identityAlive, processAlive, processStart, repositoryKey, syncDirectory } from "../core/sys.js";
export type { ProcessIdentity } from "../core/sys.js";
export type { Lease, SharedLeases } from "../core/types.js";

interface LeaseRecord extends ProcessIdentity {
	schemaVersion: 1;
	leaseId: string;
	hostname: string;
	repo: string;
	quotaGroup: string;
	acquiredAt: number;
	ttl: number;
	phase: "acquired" | "launching" | "running";
	child?: ProcessIdentity;
	launchingAt?: number;
}
function staleUnrecordedLaunch(record: LeaseRecord): boolean {
	// Older writers only recorded acquiredAt. Give current writers a full
	// grace period from launch, since the owner can die between spawn and save.
	const started = record.launchingAt ?? record.acquiredAt;
	return (
		record.phase === "launching" &&
		record.child === undefined &&
		Number.isFinite(started) &&
		Number.isFinite(record.ttl) &&
		record.ttl > 0 &&
		Date.now() - started >= record.ttl
	);
}
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
/** Only local bridge clients participate. TTL only bounds an unrecorded launch after its owner dies. */
export function createSharedLeases(root = join(AGENT_DIR, "leases"), probe = processStart): SharedLeases {
	const host = hostname();
	const owner = { pid: process.pid, processStart: probe(process.pid) ?? "" };
	function remove(dir: string, id: string) {
		// A generation-specific filename prevents a delayed reclaimer from deleting its successor.
		try {
			unlinkSync(join(dir, `${id}.json`));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		try {
			rmdirSync(dir);
		} catch (error) {
			if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
		}
	}
	function reclaim(dir: string) {
		let names: string[];
		try {
			names = readdirSync(dir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		if (names.length !== 1 || !/^[a-f0-9-]+\.json$/.test(names[0])) return;
		const path = join(dir, names[0]);
		try {
			// 边界校验：租约文件是磁盘来的，可能是 null、被截断或被别的版本写成别的形状。
			// 这里不能假设类型——`JSON.parse` 返回 null 时下一行就会 TypeError，而它会被 catch 重新抛出，
			// 结果是"一条坏租约文件把整个准入停掉"。
			const parse = (): LeaseRecord | undefined => {
				const value: unknown = JSON.parse(readFileSync(path, "utf8"));
				if (!value || typeof value !== "object") return undefined;
				const candidate = value as Partial<LeaseRecord>;
				if (typeof candidate.hostname !== "string" || typeof candidate.leaseId !== "string") return undefined;
				return candidate as LeaseRecord;
			};
			let record = parse();
			if (!record || record.hostname !== host || identityAlive(record, probe) !== false) return;
			// Re-read after proving the writer dead: it may have published a child since our first read.
			record = parse();
			if (!record || record.hostname !== host || identityAlive(record, probe) !== false) return;
			const expiredLaunch = staleUnrecordedLaunch(record);
			if (record.phase !== "acquired" && record.phase !== "running" && !expiredLaunch) return;
			if (record.phase === "running" && (!record.child || identityAlive(record.child, probe) !== false)) return;
			if (`${record.leaseId}.json` !== names[0]) return;
			remove(dir, record.leaseId);
			if (expiredLaunch) process.emitWarning(`Reclaimed expired launching lease ${record.leaseId} after owner ${record.pid} exited`);
		} catch (error) {
			if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	function claim(dir: string, record: LeaseRecord): boolean {
		reclaim(dir);
		// Publish a complete generation with the directory rename so contenders never read a half-written claim.
		const prepared = join(resolve(dir, ".."), `.prepare-${randomUUID()}`);
		mkdirSync(prepared, { mode: 0o700 });
		const path = join(prepared, `${record.leaseId}.json`);
		try {
			atomicJson(path, record);
			try {
				renameSync(prepared, dir);
			} catch (error) {
				if (["ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
				throw error;
			}
			syncDirectory(resolve(dir, ".."));
			return true;
		} finally {
			try {
				unlinkSync(path);
				rmdirSync(prepared);
			} catch {}
		}
	}
	/**
	 * 同一仓库上**别的进程**正在写的租约数（跨进程并发协商的判据，G13）。
	 *
	 * 为什么需要：`runBatch` 的 `writers` 只数**本批**的任务。两个 Pi 各派 1 个写任务时，
	 * 双方都算出 writers=1，于是都不开 worktree，最终同 cwd 互写（谁也看不见谁）。
	 * 这里按仓库（不是 cwd）统计：不同子目录仍然是同一棵工作树，必须算冲突。
	 *
	 * 只读本地磁盘、不抢任何锁：它用于**升级隔离等级**（改开 worktree / 串行），
	 * 不是准入闸门——真闸门仍由 acquire 的 slot 决定。
	 * 读不懂的租约文件一律跳过：一条坏文件不该让所有派发变成"有冲突"。
	 */
	function countForeignWriters(cwd: string): number {
		const repo = repositoryKey(cwd);
		let scopes: string[];
		try {
			scopes = readdirSync(root);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
			throw error;
		}
		let count = 0;
		for (const scope of scopes) {
			let slots: string[];
			try {
				slots = readdirSync(join(root, scope));
			} catch {
				continue;
			}
			for (const slot of slots) {
				let names: string[];
				try {
					names = readdirSync(join(root, scope, slot)).filter((name) => name.endsWith(".json"));
				} catch {
					continue;
				}
				for (const name of names) {
					try {
						const record = JSON.parse(readFileSync(join(root, scope, slot, name), "utf8")) as Partial<LeaseRecord>;
						if (record?.repo !== repo || record.hostname !== host) continue;
						if (record.pid === owner.pid && record.processStart === owner.processStart) continue;
						if (typeof record.pid !== "number" || typeof record.processStart !== "string") continue;
						if (identityAlive({ pid: record.pid, processStart: record.processStart }, probe) !== true) continue;
						count++;
					} catch {
						continue;
					}
				}
			}
		}
		return count;
	}

	function acquire(request: { cwd: string; quotaGroup: string; threadKey?: string }): Lease | undefined {
		if (!owner.processStart || identityAlive(owner, probe) !== true) throw new Error("Cannot verify lease owner identity");
		const repo = repositoryKey(request.cwd);
		// Credentials partition repository slots because unrelated quotas must not block each other.
		const scope = join(root, hash(JSON.stringify([host, repo, request.quotaGroup])));
		mkdirSync(scope, { recursive: true, mode: 0o700 });
		const record: LeaseRecord = {
			schemaVersion: 1,
			leaseId: randomUUID(),
			...owner,
			hostname: host,
			repo,
			quotaGroup: request.quotaGroup,
			acquiredAt: Date.now(),
			ttl: 300_000,
			phase: "acquired",
		};
		const dirs: string[] = [];
		// Fixed shared ceiling of two: clients with different local/adaptive limits cannot oversell it.
		for (let slot = 0; slot < 2; slot++) {
			const dir = join(scope, `slot-${slot}`);
			if (claim(dir, record)) {
				dirs.push(dir);
				break;
			}
		}
		if (!dirs.length) return undefined;
		if (request.threadKey) {
			const dir = join(scope, `thread-${hash(request.threadKey)}`);
			try {
				if (!claim(dir, record)) {
					remove(dirs[0], record.leaseId);
					return undefined;
				}
				dirs.push(dir);
			} catch (error) {
				remove(dirs[0], record.leaseId);
				throw error;
			}
		}
		let released = false,
			healthy = true;
		const save = () => {
			try {
				dirs.forEach((dir) => atomicJson(join(dir, `${record.leaseId}.json`), record));
			} catch (error) {
				healthy = false;
				throw error;
			}
		};
		return {
			id: record.leaseId,
			owner,
			hostname: host,
			healthy: () => healthy,
			launching() {
				record.phase = "launching";
				record.launchingAt = Date.now();
				// A retry can reuse the lease. The previous attempt's dead PID
				// cannot establish the identity of the child about to be spawned.
				if (record.child && identityAlive(record.child, probe) === false) delete record.child;
				save();
			},
			spawned(pid) {
				if (!pid) return;
				const start = probe(pid);
				record.child = { pid, processStart: start ?? "" };
				record.phase = "running";
				save();
			},
			spawnFailed() {
				record.phase = "acquired";
				try {
					save();
				} catch {}
			},
			release() {
				if (released) return;
				// Unknown spawn outcome or a surviving child keeps the slot occupied, even if the parent exits.
				if (record.phase === "launching" || (record.child && identityAlive(record.child, probe) !== false)) return;
				for (const dir of dirs) remove(dir, record.leaseId);
				released = true;
			},
		};
	}
	function alive(id: string): boolean | undefined {
		try {
			for (const scope of readdirSync(root).filter((name) => !name.startsWith("."))) {
				for (const slot of ["slot-0", "slot-1"]) {
					const path = join(root, scope, slot, `${id}.json`);
					let record: LeaseRecord;
					try {
						record = JSON.parse(readFileSync(path, "utf8"));
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
						return undefined;
					}
					if (record.hostname !== host) return undefined;
					if (identityAlive(record, probe) !== false) return true;
					if (record.phase === "launching") return undefined;
					return record.child ? identityAlive(record.child, probe) : false;
				}
			}
			return false;
		} catch (error) {
			return (error as NodeJS.ErrnoException).code === "ENOENT" ? false : undefined;
		}
	}
	return { acquire, alive, countForeignWriters };
}
