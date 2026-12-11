/**
 * 跨 worktree 互斥锁——移植自 merge-queue queue-lock.ts 的核心原语（MIT）。
 *
 * 不做 FIFO 排队（那是 merge-queue 的量级才需要的——多 lane 同时 landing）。
 * 我们只需要"同一时刻只有一个 merge 在 git apply"——linkSync EEXIST 原子取锁
 * + PID 存活回收就够了。
 *
 * 核心：linkSync(tmp, LOCK) → EEXIST = 别人持锁 → 等 POLL_MS 重试。
 */
import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execSync } from "node:child_process";

const POLL_MS = 200;

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function repoKey(): string {
	try {
		const d = execSync("git rev-parse --git-common-dir", { encoding: "utf8", timeout: 5000 }).trim();
		return execSync(`cd "${d}" && pwd -P`, { encoding: "utf8", timeout: 5000 }).trim();
	} catch {
		return process.cwd();
	}
}

const QUEUE_DIR = join(tmpdir(), "pi-merge-locks");

export interface QueueLock {
	acquire(opts?: { label?: string }): Promise<void>;
	release(): void;
	readonly held: boolean;
}

export function createQueueLock(queueName: string): QueueLock {
	const dir = join(QUEUE_DIR, repoKey());
	const lockFile = join(dir, `${queueName}.lock`);
	let held = false;

	return {
		get held() {
			return held;
		},
		async acquire(opts) {
			mkdirSync(dir, { recursive: true });
			while (true) {
				// 回收死锁
				if (existsSync(lockFile)) {
					try {
						const h = JSON.parse(readFileSync(lockFile, "utf8")) as { pid: number };
						if (!isAlive(h.pid)) unlinkSync(lockFile);
					} catch {
						try {
							unlinkSync(lockFile);
						} catch {
							/* ok */
						}
					}
				}

				const tmp = lockFile + ".tmp-" + Date.now();
				writeFileSync(tmp, JSON.stringify({ pid: process.pid, label: opts?.label, ts: Date.now() }));
				try {
					linkSync(tmp, lockFile);
					unlinkSync(tmp);
					held = true;
					return;
				} catch (e: unknown) {
					try {
						unlinkSync(tmp);
					} catch {
						/* ok */
					}
					if ((e as NodeJS.ErrnoException).code === "EEXIST") {
						await new Promise((r) => setTimeout(r, POLL_MS));
						continue;
					}
					throw e;
				}
			}
		},
		release() {
			if (!held) return;
			try {
				unlinkSync(lockFile);
			} catch {
				/* ok */
			}
			held = false;
		},
	};
}
