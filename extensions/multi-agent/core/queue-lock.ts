/**
 * 跨 worktree 互斥锁——移植自 merge-queue queue-lock.ts 的核心原语（MIT）。
 *
 * 不做 FIFO 排队（那是 merge-queue 的量级才需要的——多 lane 同时 landing）。
 * 我们只需要"同一时刻只有一个 merge 在 git apply"——linkSync EEXIST 原子取锁
 * + PID 存活回收就够了。
 *
 * 三个评审修掉的并发缺陷（2026-12-11，P1）：
 * 1. tmp 名必须带 pid + 随机段——否则同毫秒两进程写同一 tmp，互相截断 + linkSync 抛 ENOENT（假失败）。
 * 2. acquire 必须有超时——持锁者被 SIGSTOP/变僵尸时 `kill(pid,0)` 仍返回 true，无超时会永久挂死。
 * 3. 回收必须**比对式 unlink**——盲删有 ABA：B 读到死锁 → A 抢先替换 → B 删掉 A 的活锁 → 两个 merge 并发。
 */
import { existsSync, linkSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execSync } from "node:child_process";

const POLL_MS = 200;
const ACQUIRE_TIMEOUT_MS = 10 * 60 * 1000;

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM = 存在但无权限发信号（例如系统进程）——**是活着**。只有 ESRCH 才是死。
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function repoKey(): string {
	try {
		const d = execSync("git rev-parse --git-common-dir", { encoding: "utf8", timeout: 5000 }).trim();
		// realpathSync 而不是 `cd "…" && pwd -P`：后者把路径拼进 shell，含引号会注入/报错。
		return realpathSync(d);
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
			const deadline = Date.now() + ACQUIRE_TIMEOUT_MS;

			while (true) {
				if (Date.now() > deadline)
					throw new Error(
						`merge 锁等待超时（${ACQUIRE_TIMEOUT_MS / 60000} 分钟）：${lockFile} 被其他进程持有。先确认那个进程是否卡死，再手工清理锁文件。`,
					);

				// 回收死锁——**rename 抢占**而不是 unlink：rename 是原子操作，
				// 谁 rename 成功谁拿到"回收权"，失败者什么都不做 → ABA 窗口闭合。
				// （比对式 unlink 只是收窄窗口：重读确认后到 unlink 前，别人仍可能完成回收+取锁。）
				if (existsSync(lockFile)) {
					try {
						const first = readFileSync(lockFile, "utf8");
						const holder = JSON.parse(first) as { pid: number };
						// 陈旧读防护：判定"可回收"之后、rename 之前**重读一次**，内容变了就放弃这一轮。
						// 否则：我读到死 pid → 别人回收并取到新锁 → 我的 rename 抢走了活锁（评审 P1）。
						if (!isAlive(holder.pid) && readFileSync(lockFile, "utf8") === first) {
							const doomed = `${lockFile}.dead-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
							try {
								renameSync(lockFile, doomed); // 抢到就说明是我回收的
								unlinkSync(doomed);
							} catch {
								/* 别人先回收了：什么都不做 */
							}
						}
					} catch {
						/* 解析失败不盲删：留给下一轮，宁等不误删 */
					}
				}

				// tmp 名带 pid + 随机段：同毫秒两个进程不能写同一 tmp
				const tmp = `${lockFile}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
				try {
					writeFileSync(tmp, JSON.stringify({ pid: process.pid, label: opts?.label, ts: Date.now() }));
					linkSync(tmp, lockFile);
					held = true;
					return;
				} catch (e: unknown) {
					// 无论写在 link 前后失败都要清 tmp：写在 try 外时 ENOSPC 会留垃圾（评审 P2）。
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
				// 只删自己的锁（ABA 防护）：确认锁文件里的 pid 还是自己
				const holder = JSON.parse(readFileSync(lockFile, "utf8")) as { pid: number };
				if (holder.pid === process.pid) unlinkSync(lockFile);
			} catch {
				/* 读不到就不动手——宁可留一把待回收的死锁，也不误删别人的活锁 */
			}
			held = false;
		},
	};
}
