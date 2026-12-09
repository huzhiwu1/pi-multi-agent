/**
 * 并行派发前的内存闸门：这台机器是 WSL2（20GB / 16GB swap），实测一次派发的**增量**并不大
 * （单次 qoder 跑单 +230MB，它自己那份 chrome-devtools MCP +130MB，合计 ≈350~500MB），
 * 真正把系统压死的是"底噪"：泄漏的 SDK daemon（本次实测 15 个裸 daemon ≈3.7GB）、
 * qoder 自带服务 ≈1.6GB、webpack ≈0.6GB、多个 Pi 实例，swap 已用到 11.6/16GB。
 * 底噪这么高时再并行 4 个（≈2GB 瞬时增量）就会进 swap 抖动，WSL 可能把整个会话带走——表现为"终端自己关了"。
 *
 * 所以这里只在"可用内存"低于本次需要时降并发；单任务成本按实测 600MB（含安全余量）计。
 *
 * 所以这里在**派发之前**读一次 MemAvailable，算出这次最多并行几个；
 * 拿不准时宁可少并行（慢一点），不要赌一次把整台机器带下去。
 *
 * 边界：只读 /proc/meminfo（Linux/WSL）；其它平台或读不到时返回"不限制"，不影响原有行为。
 */
import { readFileSync } from "node:fs";

/**
 * 宿主机（WSL2）层面的警戒线：本机 `.wslconfig` 是 memory=20GB + swap=16GB，
 * 实测 swap 用到 11.6/16GB 时 Windows 会直接把整个 WSL 实例重启——所有进程一起消失，
 * 用户看到的就是"终端自动退出"（2026-12-09 两次，均以 `uptime` 归零确认）。
 * 所以判据不能只看 MemAvailable：swap 快满时**一律只跑 1 个**。
 */
const SWAP_WARN_RATIO = Number(process.env.PI_AGENT_SWAP_WARN_RATIO ?? 0.3);

function readSwapUsage(): { usedMb: number; totalMb: number; ratio: number } | undefined {
	try {
		const info = readFileSync("/proc/meminfo", "utf8");
		const total = Number(info.match(/^SwapTotal:\s+(\d+)/m)?.[1] ?? 0) / 1024;
		const free = Number(info.match(/^SwapFree:\s+(\d+)/m)?.[1] ?? 0) / 1024;
		if (!total) return undefined;
		return { usedMb: Math.round(total - free), totalMb: Math.round(total), ratio: (total - free) / total };
	} catch {
		return undefined;
	}
}

export interface MemoryBudget {
	/** 本次允许的并行数（至少 1） */
	allowed: number;
	/** 当前可用内存（MB）；读不到为 undefined 表示未做限制 */
	availableMb?: number;
	/** 给调用方的解释（为什么降了并发） */
	note?: string;
}

/**
 * 每个外部 agent 的粗估占用：qoder CLI 本体 0.3~1GB，**再加**它拉起的 MCP 子进程
 * 每任务按 400MB 估：实测单个 `qoderclicn -p` 跑单峰值增量 **232MB**（我们这侧没有额外挂 MCP——
 * 本机 `~/.pi/agent/mounts/` 是空的，那份 +130MB 的 chrome-devtools 是 qoder 读自己 settings.json 拉起来的）。
 * 也就是说"我们的派发"和用户手动开一个 qoder 的内存占用**同一量级**；真正把机器压死的是历史遗留 daemon 与 WSL 不回收。
 * 留 400MB 是给 codex（app-server ≈300MB）与上下文增长留余量。
 */
const PER_TASK_MB = Number(process.env.PI_AGENT_PER_TASK_MB ?? 400);
/** 留给系统/编辑器/其它 Pi 实例的余量（本机常年跑 IDE + 多个 Pi） */
const RESERVE_MB = Number(process.env.PI_AGENT_RESERVE_MB ?? 2000);

function readMemAvailableMb(): number | undefined {
	try {
		const match = readFileSync("/proc/meminfo", "utf8").match(/^MemAvailable:\s+(\d+)\s+kB$/m);
		return match ? Math.round(Number(match[1]) / 1024) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * 计算并行预算。`requested` 是调用方想并行几个。
 * 低于一个任务的余量也不再往下减到 0：那是"要不要干"的问题，由调用方决定，
 * 这里只保证不让 N 个同时起。
 */
export function parallelBudget(
	requested: number,
	options: { availableMb?: number; perTaskMb?: number; swapRatio?: number } = {},
): MemoryBudget {
	// swap 快满 = 宿主机已经在挣扎，这时候并行的代价是"整台机器被重启"，只跑一个
	const swap = options.swapRatio !== undefined ? { ratio: options.swapRatio } : readSwapUsage();
	if (swap && swap.ratio >= SWAP_WARN_RATIO) {
		return {
			allowed: 1,
			availableMb: options.availableMb ?? readMemAvailableMb(),
			note: `swap 已用 ${Math.round(swap.ratio * 100)}%（≈${Math.round(swap.ratio * 100)}% of ${
				"totalMb" in swap ? `${swap.totalMb}MB` : "swap"
			}）：WSL 在这种压力下会重启整个实例（终端会直接退出），本次只串行跑 1 个。`,
		};
	}
	const availableMb = options.availableMb ?? readMemAvailableMb();
	if (availableMb === undefined) return { allowed: Math.max(1, requested) };
	const perTask = options.perTaskMb ?? PER_TASK_MB;
	const affordable = Math.floor((availableMb - RESERVE_MB) / perTask);
	const allowed = Math.max(1, Math.min(requested, affordable));
	if (allowed >= requested) return { allowed, availableMb };
	return {
		allowed,
		availableMb,
		note: `可用内存约 ${availableMb}MB：本次最多并行 ${allowed} 个（每个 agent 粗估 ${perTask}MB，另留 ${RESERVE_MB}MB 余量），其余排队跑。`,
	};
}
