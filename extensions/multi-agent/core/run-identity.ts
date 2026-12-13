/**
 * 运行身份与 fencing——ARCHITECTURE-V4 §3.4。
 *
 * 为什么需要（历史 bug 类 C：假设新鲜状态）：同一个 run 目录被复用（resume、重派）时，
 * 上一轮的进程可能**还活着**并在写同一个 worktree。V3 的做法是"发现残留就导补丁提示"，
 * 但那既不能确认旧写者已死，也拦不住发现之后它继续写。
 *
 * 本模块给每个 run 一份身份（ownerPid + attemptId + startedAt + threadId），写入 `attempt.json`；
 * 复用前先 discover()：
 * - 没有身份 → 放行（首次使用）
 * - attemptId 相同 → 放行（同一 attempt 的合法重试，不能误拒）
 * - 旧 owner 已死 → 可复用（残留由 stale-worktree 显性化）
 * - 旧 owner 活着且 attemptId 不同 → **拒绝**（fencing）
 *
 * PID 复用防护：额外比对 startedAt——若记录的 startedAt 距现在超过进程最大可能存活时间
 * 且有活进程占用该 PID，判定为不同进程。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface RunIdentity {
	ownerPid: number;
	attemptId: string;
	startedAt: number;
	/** running = 这次 attempt 还在写；done = 已结算。只有 running 的 identity 才构成 fencing 障碍。 */
	status: "running" | "done";
	/**
	 * 所属后台任务（detach）。判活要按 jobId 问作业快照，而归属真源（settled 日志）
	 * 在派发期还不存在——所以身份文件必须自己带一份（SPEC-RUN-STATE §5.3 前置①）。
	 */
	jobId?: string;
	/**
	 * 已建立的会话 id（thread/resume 用）。
	 *
	 * 为什么放身份文件而不是等回执：续跑的场景正是"进程被 kill / 上限打断"，那种 run
	 * **没有回执**；放在 meta 里又会在 C2 一起消失。身份文件是唯一在派发期就在场的可写载体。
	 */
	threadId?: string;
	/** 该账户的配置目录（qoder: --config-dir）。原生会话文件在它下面，排查要能指到路径。 */
	configDir?: string;
	/**
	 * 这次 attempt 实际用的 agent / 账户 / 模型 / 强度。
	 *
	 * 为什么写进身份文件：运行卡要回答"这活是谁干的"，而 attempt.json 是**派发期唯一在场**的载体
	 * （meta.json 已退役，回执要等结束才有时压根没有）。不写这几格的后果实测过：卡片回落到
	 * CLI 默认模型，于是显示 `gpt-6.3-astra`，而这次真用的是 `gpt-6.2-sol`——卡片在说谎。
	 */
	agent?: string;
	profile?: string;
	/**
	 * 实际用的模型/强度。注意：**只有确定时才有值**——app-server 回退服务端默认模型时
	 * 真实模型未知，这里会被删掉并写 `modelFallback`，卡片据此显示"未知（已回退）"，不编造。
	 */
	model?: string;
	effort?: string;
	/** 非空 = 本次 attempt 回退过服务端默认模型，model/effort 未知（见 orchestrator 的 modelFallback 分支）。 */
	modelFallback?: string;
}

export interface DiscoverResult {
	identity?: RunIdentity;
	ownerAlive: boolean;
	/** 可以复用这个 run 目录（无身份 / 同 attempt / 旧 owner 已死） */
	reusable: boolean;
	/** 不可复用的原因——直接给调用方看，不要让它自己猜 */
	reason?: string;
}

/**
 * 读进程的真实启动时间（毫秒）。Linux 上取 /proc/<pid>/stat 第 22 字段（starttime，单位 jiffies），
 * 用它和记录的 startedAt 比对可以把 PID 复用判到**秒级**——原先"超过 7 天"的上界几乎不起作用
 * （默认 pid_max=32768，繁忙机器几小时就回绕）。
 *
 * 拿不到（非 Linux / 进程已死 / 格式变化）返回 undefined，调用方回落到宽松判定。
 */
function processStartTime(pid: number): number | undefined {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		// comm 字段可能含空格与括号，从最后一个 ')' 之后开始切，避免错位。
		const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		const startTicks = Number(rest[19]);
		if (!Number.isFinite(startTicks)) return undefined;
		const uptime = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]);
		if (!Number.isFinite(uptime)) return undefined;
		const btime = Date.now() - uptime * 1000; // 开机时刻（近似）
		return btime + (startTicks / 100) * 1000; // USER_HZ 通常 100
	} catch {
		return undefined;
	}
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM = 进程存在但没权限发信号（例如 pid 1）——那**是活着**。
		// 只有 ESRCH 才代表进程不存在。把 EPERM 当死会让 fencing 对系统进程完全失效。
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * 身份存**独立文件** `attempt.json`，不存 meta.json。
 *
 * 为什么（场景测试抓出来的真 bug）：meta.json 有多个"整对象覆写"的写者
 * （writeRunningMeta、结算、result-post…），实测派发结束后 attempt 字段已经不见了 ——
 * fencing 静默失效。独立文件的写者只有本模块，谁都覆盖不到它。
 */
export function readIdentity(runDir: string): RunIdentity | undefined {
	try {
		const attempt = JSON.parse(readFileSync(join(runDir, "attempt.json"), "utf8")) as Partial<RunIdentity>;
		if (
			attempt &&
			typeof attempt.ownerPid === "number" &&
			typeof attempt.attemptId === "string" &&
			typeof attempt.startedAt === "number"
		)
			return {
				ownerPid: attempt.ownerPid,
				attemptId: attempt.attemptId,
				startedAt: attempt.startedAt,
				status: attempt.status === "running" ? "running" : "done",
				jobId: typeof attempt.jobId === "string" ? attempt.jobId : undefined,
				// 白名单收窄时最容易漏的就是后来加的字段：readIdentity 是**唯一**读入口，
				// 少透传一个字段，`/codex resume` 就静默变成"没有可续的会话"（实测就是这么找出来的）。
				threadId: typeof attempt.threadId === "string" ? attempt.threadId : undefined,
				configDir: typeof attempt.configDir === "string" ? attempt.configDir : undefined,
			};
		return undefined;
	} catch {
		return undefined;
	}
}

/**
 * 复用前的 fence 检查。`attemptId` 是本次要用的 attempt 标识——与记录相同表示"同一 attempt 重试"。
 */
export function discover(
	runDir: string,
	attemptId: string,
	now = Date.now(),
	/** 测试注入：某个 pid 的真实启动时间（默认读 /proc）。 */
	startTimeOf: (pid: number) => number | undefined = processStartTime,
): DiscoverResult {
	const identity = readIdentity(runDir);
	if (!identity) return { ownerAlive: false, reusable: true };

	if (identity.attemptId === attemptId) return { identity, ownerAlive: isAlive(identity.ownerPid), reusable: true };
	// 已结算（done）或**本进程自己**的上一次 attempt 都不构成障碍：
	// 同一进程内对同一 run 目录的顺序派发（resume / 多 attempt）是正常流程，
	// fencing 真正要防的是**另一个进程**还在写同一目录（评审 P0 的真实场景）。
	const alive = isAlive(identity.ownerPid);
	if (identity.status === "done" || identity.ownerPid === process.pid) return { identity, ownerAlive: alive, reusable: true };

	if (!alive) return { identity, ownerAlive: false, reusable: true };

	// PID 复用判定：拿真实启动时间比对（秒级）；拿不到才回落到"超过 7 天"的粗判。
	const actualStart = startTimeOf(identity.ownerPid);
	// 容差取 60s：/proc/uptime 推算开机时刻在容器/WSL 里会漂移几百毫秒到数秒，
	// 5s 曾把"同一个进程"误判成 PID 复用（评审 P1）。超过 60s 才认为是不同进程。
	const pidReused =
		actualStart !== undefined
			? Math.abs(actualStart - identity.startedAt) > 60_000
			: now - identity.startedAt > 7 * 24 * 60 * 60 * 1000;
	if (pidReused) return { identity, ownerAlive: false, reusable: true };

	return {
		identity,
		ownerAlive: true,
		reusable: false,
		reason: `run 目录被另一轮（pid ${identity.ownerPid}，attempt ${identity.attemptId}，开始于 ${new Date(identity.startedAt).toISOString()}）占用且该进程仍在运行。先取消它，或等它结束。`,
	};
}

/**
 * 生成身份。`startedAt` 记的是**持有进程的启动时间**（不是派发时刻）——
 * PID 复用判定拿它和 /proc 里的真实启动时间比对；记成派发时刻会让长跑进程
 * 永远"对不上"，fencing 直接失效（场景测试抓到的第二个真 bug）。
 */
export function newIdentity(attemptId: string, pid = process.pid, now = Date.now(), jobId?: string): RunIdentity {
	return { ownerPid: pid, attemptId, startedAt: processStartTime(pid) ?? now, status: "running", ...(jobId ? { jobId } : {}) };
}

/**
 * 合并写身份文件的指定字段（原子替换）。
 *
 * 为什么收进本模块：`attempt.json` 只允许一个写者（PLAN-META-RETIRE §2.1 约束 2）——
 * fencing 与"会话 id 落盘"两边各自 read-modify-write 必然互相覆盖。
 */
export function updateIdentity(
	runDir: string,
	patch: Partial<Pick<RunIdentity, "status" | "threadId" | "configDir" | "agent" | "profile" | "model" | "effort" | "modelFallback">>,
): boolean {
	const current = readIdentity(runDir);
	if (!current) return false;
	return writeIdentity(runDir, { ...current, ...patch });
}

/**
 * 结算时把会话信息落到身份文件；没有身份就补一份终态身份。
 *
 * 为什么需要：被取消/未获准的 run 在 runner 之前就结算了，从来没有人登记过身份，
 * 而 `/codex resume` 与「这条提问还对不对得上」都要 threadId。原先这一格由 meta.json 的
 * `ensureSessionMetadata` 兜着；meta 退役后由本模块补写，保证 attempt.json 仍是唯一写者。
 */
export function ensureIdentity(
	runDir: string,
	patch: Partial<Pick<RunIdentity, "threadId" | "configDir" | "agent" | "profile" | "model" | "effort" | "modelFallback">>,
): boolean {
	if (readIdentity(runDir)) return updateIdentity(runDir, patch);
	if (patch.threadId === undefined && patch.configDir === undefined) return false;
	return writeIdentity(runDir, {
		ownerPid: process.pid,
		attemptId: `settle@${Date.now()}-${process.pid}`,
		startedAt: Date.now(),
		status: "done",
		...patch,
	});
}

/** 写身份（独立文件，原子替换）。 */
export function writeIdentity(runDir: string, identity: RunIdentity): boolean {
	try {
		mkdirSync(runDir, { recursive: true });
		const path = join(runDir, "attempt.json");
		const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
		writeFileSync(tmp, JSON.stringify(identity, null, 2));
		renameSync(tmp, path);
		return true;
	} catch {
		return false;
	}
}

/**
 * 生成一次派发的 attemptId。**必须每次唯一**——它正是 fencing 判"是不是同一 attempt"的键。
 * 直接用 runId 会让"旧写者还活着"这条分支永不触发（评审 P0）。
 */
export function prepareAttemptId(runId: string, now = Date.now(), pid = process.pid): string {
	return `${runId}@${now}-${pid}`;
}
