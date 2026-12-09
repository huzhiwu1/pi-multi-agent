/**
 * Keeps initialized Codex connections warm between dispatches in one Pi session.
 * The orchestrator borrows each connection exclusively because notifications and
 * interruption are scoped to one active turn. The connection owns process health.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_DIR } from "../core/config.js";
import { identityAlive, processStart, type ProcessIdentity } from "../core/sys.js";
import type { AppServerConnection } from "./app-server.js";

/**
 * 池的进程登记（跨 Pi 实例共享一份）。
 *
 * 为什么需要：`closeAll` 只在会话正常结束/`/new` 时执行；Pi 被 `kill -9` 时池里的
 * `codex app-server` 会变成孤儿（只能等空闲超时）。所以把"我起了哪些进程、主人是谁"写在
 * `AGENT_DIR/app-server-pool.json`，下次启动按 **owner 已退出 + 子进程身份匹配** 保守回收。
 *
 * 关键不变量：**owner 还活着（哪怕是另一个 Pi）一律不动**——否则会打断别人正在跑的任务。
 */
type RegistryEntry = {
	key: string;
	pid: number;
	processStart: string;
	owner: ProcessIdentity;
	at: number;
};
const REGISTRY_PATH = join(AGENT_DIR, "app-server-pool.json");
const ownIdentity = (): ProcessIdentity => ({ pid: process.pid, processStart: processStart(process.pid) ?? "" });

type InitializedConnection = { connection: AppServerConnection; handshakeMs: number };

type Entry = {
	initialized?: InitializedConnection;
	borrow: ReturnType<typeof createBorrow>;
	idle?: ReturnType<typeof setTimeout>;
	retired?: boolean;
};

export function appServerConnectionKey(launch: { bin: string; cwd: string; env?: NodeJS.ProcessEnv }) {
	return JSON.stringify([launch.bin, (launch.env ?? process.env).CODEX_HOME ?? null, launch.cwd]);
}

export function createAppServerPool(idleMs = readIdleMs()) {
	const entries = new Map<string, Entry>();
	const readRegistry = (): RegistryEntry[] => {
		try {
			const value = JSON.parse(readFileSync(REGISTRY_PATH, "utf8"));
			return Array.isArray(value) ? (value as RegistryEntry[]) : [];
		} catch {
			return [];
		}
	};
	const writeRegistry = (rows: RegistryEntry[]) => {
		try {
			writeFileSync(REGISTRY_PATH, `${JSON.stringify(rows, null, 2)}\n`, { mode: 0o600 });
		} catch {
			/* 登记失败不影响复用：它只服务于"崩溃后清理"这条兜底路径 */
		}
	};
	/** 只增删自己的条目，别人的原样保留。 */
	const recordEntry = (entry: RegistryEntry) => {
		const rows = readRegistry().filter((row) => !(row.pid === entry.pid && row.key === entry.key));
		rows.push(entry);
		writeRegistry(rows);
	};
	const forgetEntry = (pid: number | undefined, key: string) => {
		if (pid === undefined) return;
		writeRegistry(readRegistry().filter((row) => !(row.pid === pid && row.key === key)));
	};
	const evict = (key: string, entry: Entry) => {
		// An old process can report its exit after the key has been reused.
		if (entries.get(key) !== entry) return;
		entries.delete(key);
		forgetEntry(entry.initialized?.connection.pid, key);
		clearTimeout(entry.idle);
		entry.borrow.finish();
	};

	// 复用命中/新建连接计数：只有在"回执能引用数字"的前提下，暖启动才可以被验收
	let reuseHits = 0;
	let spawnCount = 0;
	async function acquireConnection(
		key: string,
		launch: () => Promise<AppServerConnection>,
		signal?: AbortSignal,
	): Promise<InitializedConnection & { warm: boolean }> {
		while (true) {
			signal?.throwIfAborted();
			const current = entries.get(key);
			if (!current) break;
			if (current.initialized?.connection.isClosed) {
				evict(key, current);
				break;
			}
			if (current.idle && current.initialized) {
				clearTimeout(current.idle);
				current.idle = undefined;
				current.borrow = createBorrow();
				// Warm belongs to this borrow. The original handshake cost belongs to the connection.
				reuseHits += 1;
				return { ...current.initialized, warm: true };
			}
			// The scheduler owns admission. A connection still needs exclusive access
			// because a second borrower would replace the active turn's subscription.
			await waitForBorrow(current.borrow.finished, signal);
		}

		const entry: Entry = { borrow: createBorrow() };
		entries.set(key, entry);
		try {
			// Start after the borrow wait so contention never inflates the handshake measurement.
			const startedAt = performance.now();
			const connection = await launch();
			spawnCount += 1;
			const initialized = { connection, handshakeMs: performance.now() - startedAt };
			entry.initialized = initialized;
			if (connection.pid !== undefined)
				recordEntry({
					key,
					pid: connection.pid,
					processStart: processStart(connection.pid) ?? "",
					owner: ownIdentity(),
					at: Date.now(),
				});
			void connection.closed.then(() => evict(key, entry));
			return { ...initialized, warm: false };
		} catch (error) {
			evict(key, entry);
			throw error;
		}
	}

	function releaseAfterTurn(key: string, connection: AppServerConnection, { keepForResume }: { keepForResume: boolean }) {
		const entry = entries.get(key);
		if (entry?.initialized?.connection !== connection) return;
		if (!keepForResume || entry.retired || connection.isClosed) {
			evict(key, entry);
			connection.close();
			return;
		}
		// Fresh threads also benefit from avoiding a second handshake, so
		// successful turns remain warm even when they have no resume target.
		entry.idle = setTimeout(() => {
			evict(key, entry);
			connection.close();
		}, idleMs);
		entry.idle.unref();
		entry.borrow.finish();
	}

	/**
	 * 回收"主人已经不在了"的池进程。
	 *
	 * 判据必须同时满足，缺一不动：
	 *  1. owner 进程**确认**已退出（`identityAlive` 返回 false，不是 undefined）
	 *  2. 子进程身份仍匹配（pid + 启动标识一致，防 PID 复用误杀）
	 * 满足就 kill 并从登记里删；owner 还活着 → 保留（可能是另一个 Pi 在用）。
	 */
	function reapStale(): number {
		const kept: RegistryEntry[] = [];
		let reaped = 0;
		for (const row of readRegistry()) {
			const owned = entries.get(row.key)?.initialized?.connection.pid === row.pid;
			if (owned) {
				kept.push(row);
				continue;
			}
			const ownerAlive = identityAlive(row.owner);
			const childAlive = identityAlive({ pid: row.pid, processStart: row.processStart });
			if (ownerAlive !== false) {
				// owner 还在（或无法确认）：可能是别的 Pi 的池，绝不碰。
				kept.push(row);
				continue;
			}
			if (childAlive === true) {
				try {
					process.kill(row.pid, "SIGKILL");
					reaped++;
				} catch {
					/* 已经退出：登记照删 */
				}
			}
			// owner 已死：无论子进程是否还在，这条登记都不再有意义。
		}
		writeRegistry(kept);
		return reaped;
	}

	function closeAll() {
		for (const [key, entry] of entries) {
			// Session switches retire active turns without interrupting their work.
			entry.retired = true;
			if (!entry.idle) continue;
			evict(key, entry);
			entry.initialized?.connection.close();
		}
	}

	return {
		acquireConnection,
		async getConnection(...args: Parameters<typeof acquireConnection>) {
			return (await acquireConnection(...args)).connection;
		},
		releaseAfterTurn,
		closeAll,
		/** 退出路径：活动连接也立刻关（closeAll 只标 retired，退出时不该留） */
		closeAllNow() {
			for (const [key, entry] of entries) {
				entry.retired = true;
				evict(key, entry);
				try {
					entry.initialized?.connection.close();
				} catch {
					/* 关闭失败不阻止退出 */
				}
			}
		},
		reapStale,
		stats() {
			const idle = [...entries.values()].filter((entry) => entry.idle).length;
			return { total: entries.size, idle, active: entries.size - idle };
		},
		/** 复用统计：命中次数是"暖启动真的生效了"的可观测证据 */
		reuseStats() {
			return { hits: reuseHits, spawns: spawnCount };
		},
	};
}

function createBorrow() {
	let finish!: () => void;
	const finished = new Promise<void>((resolve) => {
		finish = resolve;
	});
	return { finished, finish };
}

async function waitForBorrow(finished: Promise<void>, signal?: AbortSignal) {
	if (!signal) return finished;
	let abort!: () => void;
	const aborted = new Promise<never>((_resolve, reject) => {
		abort = () => reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
	});
	try {
		await Promise.race([finished, aborted]);
	} finally {
		signal.removeEventListener("abort", abort);
	}
}

function readIdleMs() {
	const raw = process.env.PI_MULTI_AGENT_APPSERVER_IDLE_MS;
	const parsed = raw?.trim() ? Number(raw) : NaN;
	return Number.isInteger(parsed) && parsed >= 0 && parsed <= 2_147_483_647 ? parsed : 600_000;
}

export type AppServerPool = ReturnType<typeof createAppServerPool>;
