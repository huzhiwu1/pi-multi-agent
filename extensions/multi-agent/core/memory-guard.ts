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
 * 每任务按 600MB 估是**实测值上取整**（qoder 跑单 +230MB、它那份 MCP +130MB，合计 ≈350~500MB）。
 * 估大了只是慢一点，估小了就是把整台机器带下去。
 */
const PER_TASK_MB = Number(process.env.PI_AGENT_PER_TASK_MB ?? 600);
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
export function parallelBudget(requested: number, options: { availableMb?: number; perTaskMb?: number } = {}): MemoryBudget {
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
