/**
 * 非正常退出取证：Pi 被 SIGKILL、终端窗口消失、WSL 重启时，`session_shutdown` 根本不会跑，
 * 于是事后只能靠"uptime + 内存"反推，猜错了很多次（本仓库 I-018 记过同类）。
 *
 * 做法是标准的"脏标记"：启动时写 `clean:false`，正常关闭时改写 `clean:true`。
 * 下次启动读上一次的记录：
 *   - 缺文件        → 首次安装，不提示；
 *   - pid 相同      → 同一个进程重载扩展（/reload），不算异常；
 *   - clean !== true → 上一次没走完关闭流程，按"非正常退出"提示并带上时间与 pid。
 *
 * 边界：只记证据，不做任何自动处置——被杀的原因（OOM/终端崩溃/WSL 重启）不在我们控制内，
 * 但"什么时候、哪个 pid、是不是走到了关闭流程"必须留下来，否则每次都只能猜。
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_DIR } from "./config.js";
import { processAlive } from "./sys.js";

// 目录可注入：用例要隔离，否则测试会覆盖真实会话的标记文件（那样连"上次异常退出"都测不准）
const markerPath = (dir: string) => join(dir, "last-exit.json");

export interface InterruptedRun {
	runId: string;
	agent: string;
	/** 续跑标识：codex=threadId，qoder=sessionId */
	resume?: string;
}

export interface ExitMarker {
	pid: number;
	at: number;
	clean: boolean;
	finishedAt?: number;
	/** 退出时被中止的任务：下次启动要能回答"为什么需要续跑" */
	interrupted?: InterruptedRun[];
}

function write(marker: ExitMarker, dir: string): void {
	try {
		mkdirSync(dir, { recursive: true });
		writeFileSync(markerPath(dir), `${JSON.stringify(marker)}\n`, { mode: 0o600 });
	} catch {
		/* 取证失败不能影响启动/关闭流程 */
	}
}

export function readExitMarker(dir = AGENT_DIR): ExitMarker | undefined {
	try {
		const parsed = JSON.parse(readFileSync(markerPath(dir), "utf8")) as Partial<ExitMarker>;
		if (typeof parsed?.pid !== "number" || typeof parsed?.at !== "number") return undefined;
		return {
			pid: parsed.pid,
			at: parsed.at,
			clean: parsed.clean === true,
			...(typeof parsed.finishedAt === "number" ? { finishedAt: parsed.finishedAt } : {}),
			// 中止清单必须带回：启动提示要用它说清"为什么需要续跑"
			...(Array.isArray(parsed.interrupted) ? { interrupted: parsed.interrupted as InterruptedRun[] } : {}),
		};
	} catch {
		return undefined;
	}
}

/** 会话开始：先判定上一次，再把本次写成"进行中"。 */
export function markSessionStart(
	now = Date.now(),
	pid = process.pid,
	dir = AGENT_DIR,
	alive: (candidate: number) => boolean | undefined = processAlive,
): { unclean?: ExitMarker; other?: ExitMarker } {
	const previous = readExitMarker(dir);
	write({ pid, at: now, clean: false }, dir);
	if (!previous || previous.clean || previous.pid === pid) return {};
	// 上一个会话的进程**还活着**（多实例/多目录同时跑）：那不是"非正常退出"，
	// 只是另一个 Pi 还在工作。误报会让用户以为崩溃，实测已发生过一次（tmux 新开会话时）。
	if (alive(previous.pid) === true) return { other: previous };
	return { unclean: previous };
}

export function markSessionEnd(now = Date.now(), pid = process.pid, dir = AGENT_DIR, interrupted?: InterruptedRun[]): void {
	write(
		{
			pid,
			at: readExitMarker(dir)?.at ?? now,
			clean: true,
			finishedAt: now,
			...(interrupted?.length ? { interrupted } : {}),
		},
		dir,
	);
}

/**
 * 上一次会话写的退出标记。
 *
 * 为什么单独暴露：`markSessionStart` 会立刻把标记覆盖成"进行中"，之后再读就拿不到
 * "上次中止过哪些任务"了——启动提示要靠它。
 */
export function readLastExitMarker(dir = AGENT_DIR): ExitMarker | undefined {
	return readExitMarker(dir);
}

/** 上次退出中止过任务时，启动就该把"中止了什么、怎么续"说清楚。 */
export function describeInterrupted(runs: InterruptedRun[], limit = 3): string {
	const shown = runs.slice(0, limit).map((run) => `${run.agent} · ${run.runId}`);
	const more = runs.length > limit ? ` 等 ${runs.length} 个` : "";
	return `上次退出中止了 ${runs.length} 个任务${more}：${shown.join("、")}。续跑用 /codex resume <run-id>（不会自动重派）。`;
}

/** 给用户看的一句话；时间用本地时间，便于和终端/系统日志对照。 */
export function describeUncleanExit(marker: ExitMarker, now = Date.now()): string {
	const when = new Date(marker.at).toLocaleString();
	const gap = Math.max(1, Math.round((now - marker.at) / 1000));
	return `上次非正常退出：${when}（pid=${marker.pid}，未走到关闭流程；距今 ${gap}s）。之后如果有残留常驻进程/作业，用 /agent cleanup 与 /codex jobs 核对。`;
}
