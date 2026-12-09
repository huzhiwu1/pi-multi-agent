/**
 * 只读内存盘点：回答"为什么并行派发会把机器压死"。
 *
 * 结论来自实测（2026-12-09）：单次派发增量只有 ≈350~500MB（qoder 跑单 +230MB、它那份 MCP +130MB），
 * 真正吃内存的是**底噪**——泄漏的 SDK daemon（裸 `qoderclicn`，实测 15 个 ≈3.7GB）、
 * qoder 自带服务、webpack、多个 Pi 实例。所以这里只报告、不杀进程：
 * 哪些能停由人判断（有些 daemon 是别的 bot 在用的）。
 */
import { readFileSync, readdirSync } from "node:fs";

export interface MemSnapshot {
	availableMb?: number;
	swapUsedMb?: number;
	swapTotalMb?: number;
	daemons: { pid: number; rssMb: number; ageSec: number }[];
	daemonRssMb: number;
}

function procStat(pid: string): { rssMb: number; ageSec: number } | undefined {
	try {
		const status = readFileSync(`/proc/${pid}/status`, "utf8");
		const rssKb = Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0);
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		// /proc/<pid>/stat 的第 22 个字段是启动时刻（单位 jiffies），换算成存活秒数
		const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		const startTicks = Number(fields[19]);
		const uptime = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]);
		const hz = 100;
		return { rssMb: Math.round(rssKb / 1024), ageSec: Math.max(0, Math.round(uptime - startTicks / hz)) };
	} catch {
		return undefined;
	}
}

/** 裸 `qoderclicn`（无参数）= SDK startDaemon 拉起的 daemon；带 -p 的跑单会自己退出 */
export function scanMemory(): MemSnapshot {
	let availableMb: number | undefined;
	let swapTotalMb: number | undefined;
	let swapFreeMb: number | undefined;
	try {
		const meminfo = readFileSync("/proc/meminfo", "utf8");
		availableMb = Math.round(Number(meminfo.match(/^MemAvailable:\s+(\d+)/m)?.[1] ?? 0) / 1024);
		swapTotalMb = Math.round(Number(meminfo.match(/^SwapTotal:\s+(\d+)/m)?.[1] ?? 0) / 1024);
		swapFreeMb = Math.round(Number(meminfo.match(/^SwapFree:\s+(\d+)/m)?.[1] ?? 0) / 1024);
	} catch {
		/* 非 Linux：只报 daemon 列表 */
	}
	const daemons: MemSnapshot["daemons"] = [];
	try {
		for (const pid of readdirSync("/proc")) {
			if (!/^\d+$/.test(pid)) continue;
			const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
			// 只有"就一个词且是 qoderclicn"的才算裸 daemon
			if (cmdline.length !== 1 || !/qoderclicn$/.test(cmdline[0])) continue;
			const stat = procStat(pid);
			if (stat) daemons.push({ pid: Number(pid), ...stat });
		}
	} catch {
		/* 读不到 /proc 就算了 */
	}
	const daemonRssMb = daemons.reduce((sum, entry) => sum + entry.rssMb, 0);
	return {
		availableMb,
		swapTotalMb,
		swapUsedMb: swapTotalMb !== undefined && swapFreeMb !== undefined ? swapTotalMb - swapFreeMb : undefined,
		daemons: daemons.sort((a, b) => b.rssMb - a.rssMb),
		daemonRssMb,
	};
}

/** 给人看的一段话；不含任何"建议杀"的自动动作 */
export function describeMemory(snapshot: MemSnapshot = scanMemory()): string {
	const lines = [
		`可用内存 ${snapshot.availableMb ?? "?"}MB` +
			(snapshot.swapUsedMb !== undefined ? `　swap ${snapshot.swapUsedMb}/${snapshot.swapTotalMb}MB 已用` : ""),
		`裸 qoder daemon ${snapshot.daemons.length} 个，合计 ${snapshot.daemonRssMb}MB` +
			(snapshot.daemons.length ? `（最老的 ${Math.round(Math.max(...snapshot.daemons.map((d) => d.ageSec)) / 3600)} 小时）` : ""),
		"",
		"单次派发实测增量 ≈350~500MB（跑单 +230MB、它那份 MCP +130MB）；并行 N 个 ≈ N×600MB。",
		"这些 daemon 有多个是别的 bot 在用的，是否回收请你判断（我不自动杀）。",
	];
	return lines.join("\n");
}

