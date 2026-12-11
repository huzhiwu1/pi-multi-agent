/**
 * 运行身份与 fencing——ARCHITECTURE-V4 §3.4。
 *
 * 为什么需要（历史 bug 类 C：假设新鲜状态）：同一个 run 目录被复用（resume、重派）时，
 * 上一轮的进程可能**还活着**并在写同一个 worktree。V3 的做法是"发现残留就导补丁提示"，
 * 但那既不能确认旧写者已死，也拦不住发现之后它继续写。
 *
 * 本模块给每个 run 一份身份（ownerPid + attemptId + startedAt），写入 meta.json；
 * 复用前先 discover()：
 * - 没有身份 → 放行（首次使用）
 * - attemptId 相同 → 放行（同一 attempt 的合法重试，不能误拒）
 * - 旧 owner 已死 → 可复用（残留由 stale-worktree 显性化）
 * - 旧 owner 活着且 attemptId 不同 → **拒绝**（fencing）
 *
 * PID 复用防护：额外比对 startedAt——若记录的 startedAt 距现在超过进程最大可能存活时间
 * 且有活进程占用该 PID，判定为不同进程。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface RunIdentity {
	ownerPid: number;
	attemptId: string;
	startedAt: number;
}

export interface DiscoverResult {
	identity?: RunIdentity;
	ownerAlive: boolean;
	/** 可以复用这个 run 目录（无身份 / 同 attempt / 旧 owner 已死） */
	reusable: boolean;
	/** 不可复用的原因——直接给调用方看，不要让它自己猜 */
	reason?: string;
}

const MAX_PROCESS_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000; // PID 复用判定的保守上界

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** 读 meta.json 里的身份（不存在或损坏都返回 undefined——那不是错误，是"首次使用"）。 */
export function readIdentity(runDir: string): RunIdentity | undefined {
	try {
		const meta = JSON.parse(readFileSync(join(runDir, "meta.json"), "utf8")) as Partial<RunIdentity>;
		if (typeof meta.ownerPid === "number" && typeof meta.attemptId === "string" && typeof meta.startedAt === "number")
			return { ownerPid: meta.ownerPid, attemptId: meta.attemptId, startedAt: meta.startedAt };
		return undefined;
	} catch {
		return undefined;
	}
}

/**
 * 复用前的 fence 检查。`attemptId` 是本次要用的 attempt 标识——与记录相同表示"同一 attempt 重试"。
 */
export function discover(runDir: string, attemptId: string, now = Date.now()): DiscoverResult {
	const identity = readIdentity(runDir);
	if (!identity) return { ownerAlive: false, reusable: true };

	if (identity.attemptId === attemptId) return { identity, ownerAlive: isAlive(identity.ownerPid), reusable: true };

	const alive = isAlive(identity.ownerPid);
	if (!alive) return { identity, ownerAlive: false, reusable: true };

	// PID 复用：记录的进程早已超过任何进程的合理寿命 → 这个 PID 现在属于别人。
	if (now - identity.startedAt > MAX_PROCESS_LIFETIME_MS) return { identity, ownerAlive: false, reusable: true };

	return {
		identity,
		ownerAlive: true,
		reusable: false,
		reason: `run 目录被另一轮（pid ${identity.ownerPid}，attempt ${identity.attemptId}，开始于 ${new Date(identity.startedAt).toISOString()}）占用且该进程仍在运行。先取消它，或等它结束。`,
	};
}

/** 生成新 attempt 的身份。调用方写进 meta.json（用 updateMeta，保持单一写者）。 */
export function newIdentity(attemptId: string, pid = process.pid, now = Date.now()): RunIdentity {
	return { ownerPid: pid, attemptId, startedAt: now };
}

/**
 * 生成一次派发的 attemptId。**必须每次唯一**——它正是 fencing 判"是不是同一 attempt"的键。
 * 直接用 runId 会让"旧写者还活着"这条分支永不触发（评审 P0）。
 */
export function prepareAttemptId(runId: string, now = Date.now(), pid = process.pid): string {
	return `${runId}@${now}-${pid}`;
}
