/**
 * Keeps initialized Codex connections warm between dispatches in one Pi session.
 * The orchestrator borrows each connection exclusively because notifications and
 * interruption are scoped to one active turn. The connection owns process health.
 */
import type { AppServerConnection } from "./app-server.js";

type Entry = {
	connection?: AppServerConnection;
	borrow: ReturnType<typeof createBorrow>;
	idle?: ReturnType<typeof setTimeout>;
	retired?: boolean;
};

export function appServerConnectionKey(launch: { bin: string; cwd: string; env?: NodeJS.ProcessEnv }) {
	return JSON.stringify([launch.bin, (launch.env ?? process.env).CODEX_HOME ?? null, launch.cwd]);
}

export function createAppServerPool(idleMs = readIdleMs()) {
	const entries = new Map<string, Entry>();
	const evict = (key: string, entry: Entry) => {
		// An old process can report its exit after the key has been reused.
		if (entries.get(key) !== entry) return;
		entries.delete(key);
		clearTimeout(entry.idle);
		entry.borrow.finish();
	};

	async function getConnection(key: string, launch: () => Promise<AppServerConnection>, signal?: AbortSignal): Promise<AppServerConnection> {
		while (true) {
			signal?.throwIfAborted();
			const current = entries.get(key);
			if (!current) break;
			if (current.connection?.isClosed) {
				evict(key, current);
				break;
			}
			if (current.idle && current.connection) {
				clearTimeout(current.idle);
				current.idle = undefined;
				current.borrow = createBorrow();
				return current.connection;
			}
			// The scheduler owns admission. A connection still needs exclusive access
			// because a second borrower would replace the active turn's subscription.
			await waitForBorrow(current.borrow.finished, signal);
		}

		const entry: Entry = { borrow: createBorrow() };
		entries.set(key, entry);
		try {
			const connection = await launch();
			entry.connection = connection;
			void connection.closed.then(() => evict(key, entry));
			return connection;
		} catch (error) {
			evict(key, entry);
			throw error;
		}
	}

	function releaseAfterTurn(key: string, connection: AppServerConnection, { keepForResume }: { keepForResume: boolean }) {
		const entry = entries.get(key);
		if (entry?.connection !== connection) return;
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

	function closeAll() {
		for (const [key, entry] of entries) {
			// Session switches retire active turns without interrupting their work.
			entry.retired = true;
			if (!entry.idle) continue;
			evict(key, entry);
			entry.connection?.close();
		}
	}

	return {
		getConnection,
		releaseAfterTurn,
		closeAll,
		stats() {
			const idle = [...entries.values()].filter((entry) => entry.idle).length;
			return { total: entries.size, idle, active: entries.size - idle };
		},
	};
}

function createBorrow() {
	let finish!: () => void;
	const finished = new Promise<void>((resolve) => { finish = resolve; });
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
