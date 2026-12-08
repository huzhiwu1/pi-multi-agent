import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
	closeSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmdirSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { AGENT_DIR } from "../core/config.js";

export interface ProcessIdentity {
	pid: number;
	processStart: string;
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
/** Linux uses boot ID + kernel start ticks; Darwin uses the kernel process start date. */
export function processStart(pid: number): string | undefined {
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
		renameSync(tmp, path);
		syncDirectory(resolve(path, ".."));
	} finally {
		try {
			unlinkSync(tmp);
		} catch {}
	}
}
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
}
export interface Lease {
	id: string;
	owner: ProcessIdentity;
	hostname: string;
	healthy(): boolean;
	launching(): void;
	spawned(pid: number | undefined): void;
	spawnFailed(): void;
	release(): void;
}
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export function repositoryKey(cwd: string): string {
	const git = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
		cwd,
		encoding: "utf8",
		timeout: 2000,
		env: { ...process.env, LC_ALL: "C" },
	});
	if (git.status !== 0 && !/not a git repository/i.test(git.stderr ?? "")) throw new Error("Cannot determine shared repository scope");
	return realpathSync(git.status === 0 ? git.stdout.trim() : cwd);
}
/** Only local bridge clients participate. TTL is descriptive, never permission to steal a live slot. */
export function createSharedLeases(root = join(AGENT_DIR, "leases"), probe = processStart) {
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
			let record: LeaseRecord = JSON.parse(readFileSync(path, "utf8"));
			if (record.hostname !== host || identityAlive(record, probe) !== false) return;
			// Re-read after proving the writer dead: it may have published a child since our first read.
			record = JSON.parse(readFileSync(path, "utf8"));
			if (record.hostname !== host || identityAlive(record, probe) !== false || record.phase === "launching") return;
			if (record.phase !== "acquired" && record.phase !== "running") return;
			if (record.phase === "running" && (!record.child || identityAlive(record.child, probe) !== false)) return;
			if (`${record.leaseId}.json` === names[0]) remove(dir, record.leaseId);
		} catch (error) {
			if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	function claim(dir: string, record: LeaseRecord): boolean {
		reclaim(dir);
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
	function acquire(request: { cwd: string; quotaGroup: string; threadKey?: string }): Lease | undefined {
		if (!owner.processStart || identityAlive(owner, probe) !== true) throw new Error("Cannot verify lease owner identity");
		const repo = repositoryKey(request.cwd);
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
	return { acquire, alive };
}
export type SharedLeases = ReturnType<typeof createSharedLeases>;
