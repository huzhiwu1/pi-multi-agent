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

// 目录可注入：用例要隔离，否则测试会覆盖真实会话的标记文件（那样连"上次异常退出"都测不准）
const markerPath = (dir: string) => join(dir, "last-exit.json");

export interface ExitMarker {
	pid: number;
	at: number;
	clean: boolean;
	finishedAt?: number;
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
		};
	} catch {
		return undefined;
	}
}

/** 会话开始：先判定上一次，再把本次写成"进行中"。 */
export function markSessionStart(now = Date.now(), pid = process.pid, dir = AGENT_DIR): { unclean?: ExitMarker } {
	const previous = readExitMarker(dir);
	write({ pid, at: now, clean: false }, dir);
	if (!previous || previous.clean || previous.pid === pid) return {};
	return { unclean: previous };
}

export function markSessionEnd(now = Date.now(), pid = process.pid, dir = AGENT_DIR): void {
	write({ pid, at: readExitMarker(dir)?.at ?? now, clean: true, finishedAt: now }, dir);
}

/** 给用户看的一句话；时间用本地时间，便于和终端/系统日志对照。 */
export function describeUncleanExit(marker: ExitMarker, now = Date.now()): string {
	const when = new Date(marker.at).toLocaleString();
	const gap = Math.max(1, Math.round((now - marker.at) / 1000));
	return `上次非正常退出：${when}（pid=${marker.pid}，未走到关闭流程；距今 ${gap}s）。之后如果有残留常驻进程/作业，用 /agent-cleanup 与 /codex-jobs 核对。`;
}
