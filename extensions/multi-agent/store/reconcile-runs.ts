/**
 * 未结账的 run 收尾（reconcile）：产物还在、回执没写。
 *
 * 为什么在 store 层：它做的是"读心跳 + 写回执"这类**持久化修复**，只依赖磁盘格式，
 * 不参与编排；放在 core 时为了写回执必须反向 import store 与 run（ARCH-MAP 里的三条反向依赖）。
 * 移动后 core 保持"只有契约与纯逻辑"，store 可以自由使用 core。
 *
 * 场景：Pi 被 kill -9 / 终端消失 / WSL 重启时，写回执的代码在我们的消费循环里，
 * 循环一死，run 目录就停在"有产物、没 receipt.json"——`/codex runs` 看不到结论，
 * 回收器也无法判定这个 worktree 能不能删（判据要求 run 有终态回执）。
 *
 * 做法刻意保持简单：**只写一条"未结账"回执**，内容全部来自磁盘已有事实，
 * 不做重放、不去推测模型说了什么。三条门槛缺一不可：
 *   1. 没有 receipt.json（有就不动，幂等）；
 *   2. heartbeat 的 pid 已经不在（还活着说明另有进程在写，绝不插手）；
 *   3. heartbeat 已经陈旧（默认 10 分钟），避免和刚重启的会话抢同一份目录。
 *
 * 不做什么：不读 codex 的 rollout 去补历史（那是另一件事，且会引入格式耦合），
 * 不尝试把 run 标记成 completed（产物在 != 验收过），统一记 failed + 明确原因。
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { RUNS_DIR } from "../core/config.js";
import { processAlive } from "../core/sys.js";
import { readHeartbeat } from "./heartbeat.js";
import { buildReceipt, writeReceipt } from "./receipt.js";
import { syntheticFailure } from "../core/report-result.js";

/**
 * 退出路径专用：对自己登记过、已写 `interrupted.json` 的 run **立刻**补回执。
 *
 * 正常退出时进程还活着、心跳也新鲜，三条门槛全不满足；但这正是最该结账的时刻——
 * 调用与结果必须成对（tool_call ↔ tool_result），否则下次启动只剩"没回执"的空记录。
 */
export function closeInterruptedRuns(runDirs: string[]): number {
	let closed = 0;
	for (const runDir of runDirs) {
		if (existsSync(join(runDir, "receipt.json"))) continue;
		const name = runDir.split("/").pop() ?? runDir;
		const result = syntheticFailure(name, "未结账：Pi 退出时中止（策略：退出即作废，不续跑）");
		result.runDir = runDir;
		const receipt = buildReceipt(name, result, undefined);
		if (!receipt) continue;
		try {
			writeReceipt(runDir, receipt);
			closed += 1;
		} catch {
			/* 写不进去也不阻止退出 */
		}
	}
	return closed;
}

export interface ReconcileResult {
	closed: { runId: string; reason: string }[];
	skipped: number;
}

const DEFAULT_OLDER_THAN_MS = 10 * 60_000;

/**
 * 前提：run 目录里的东西是我们自己写的，所以"没回执"只有两种可能——写的人死了，或者还在写。
 * 只有拿到"人已死 + 已陈旧"两个证据才补，宁可不补也不能给正在跑的任务写假回执。
 */
/**
 * 读 report.json 的 status——对账口径（§3.5）：产物里已经有结论时，回执要**照它写**，
 * 不能一律记 failed（那会把"完成了但没来得及写回执"的 run 误判成失败）。
 * 读不到 / 字段非法 → undefined（调用方回落到"未结账"的 failed）。
 */
export function readReportStatus(runDir: string): "completed" | "partial" | "blocked" | "failed" | undefined {
	try {
		const raw = JSON.parse(readFileSync(join(runDir, "report.json"), "utf8")) as { status?: unknown };
		const status = typeof raw.status === "string" ? raw.status : "";
		return status === "completed" || status === "partial" || status === "blocked" || status === "failed" ? status : undefined;
	} catch {
		return undefined;
	}
}

export function reconcileUnclosedRuns(
	options: {
		runsDir?: string;
		olderThanMs?: number;
		now?: number;
		dryRun?: boolean;
	} = {},
): ReconcileResult {
	const runsDir = options.runsDir ?? RUNS_DIR;
	const olderThanMs = options.olderThanMs ?? DEFAULT_OLDER_THAN_MS;
	const now = options.now ?? Date.now();
	const closed: ReconcileResult["closed"] = [];
	let skipped = 0;
	if (!existsSync(runsDir)) return { closed, skipped };

	for (const name of readdirSync(runsDir)) {
		const runDir = join(runsDir, name);
		try {
			if (!statSync(runDir).isDirectory()) continue;
		} catch {
			continue;
		}
		if (existsSync(join(runDir, "receipt.json"))) continue;
		const heartbeat = readHeartbeat(runDir);
		// 拿不到 heartbeat：可能刚创建还没 beat，也可能目录是半成品；一律不动。
		if (!heartbeat) {
			skipped += 1;
			continue;
		}
		if (heartbeat.pid !== undefined && processAlive(heartbeat.pid) !== false) {
			skipped += 1;
			continue;
		}
		if (now - heartbeat.at < olderThanMs) {
			skipped += 1;
			continue;
		}
		const reported = readReportStatus(runDir);
		const reason = `未结账：写回执的进程已退出（pid=${heartbeat.pid ?? "?"}，最后心跳 ${Math.round((now - heartbeat.at) / 1000)}s 前，阶段 ${heartbeat.phase}）`;
		if (!options.dryRun) {
			// 产物里已有结论就照它记（completed 不能被对账改写成 failed）；
			// 没有产物才是真"未结账"，统一记 failed。
			const base = syntheticFailure(name, reason);
			// report.status 到内部 Status 的**显式映射**（评审 P1）：partial/blocked 不在 Status 联合里，
			// 直接断言塞进去会让 receiptStatusOf 返回 undefined → buildReceipt 返回 undefined →
			// 回执永远写不出 → run 没有终态、每次启动重复对账、worktree 无法回收。
			const mapped = reported === "completed" ? "completed" : reported === "failed" ? "failed" : reported ? "skipped" : undefined;
			const result = mapped ? ({ ...base, status: mapped } as typeof base) : base;
			result.runDir = runDir;
			const receipt = buildReceipt(name, result, undefined);
			// buildReceipt 对未知状态返回 undefined：那就别写半个回执，交给人工。
			if (!receipt) {
				skipped += 1;
				continue;
			}
			writeReceipt(runDir, receipt);
		}
		closed.push({ runId: name, reason });
	}
	return { closed, skipped };
}

/** 会话启动时用：静默补账，失败不影响启动。 */
export function reconcileQuietly(): number {
	try {
		return reconcileUnclosedRuns().closed.length;
	} catch {
		return 0;
	}
}
