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
export function repositoryKey(cwd: string): string {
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
