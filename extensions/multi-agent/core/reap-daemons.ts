/**
 * 回收孤儿 daemon：qoder SDK 起的 daemon 由 Pi 在会话结束时 shutdown；
 * 但 Pi 被强杀（本轮就是：并行派发把系统压垮）时没人收尾，它们会以 ppid=1 的形式留好几天。
 * 实测这台机器上挂了 4 个 5~8 天的 qoderclicn，合计约 1.7GB，占掉本就不多的可用内存。
 *
 * 判据保守：只杀 **ppid==1**（没人管）且 **运行超过 1 小时** 且 cmdline 里是 qoderclicn 的进程。
 * 交互里正在跑的 qoder 一定有自己的父进程，不会被误杀。
 */
import { readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

export interface OrphanDaemon {
	pid: number;
	rssMb: number;
	elapsedSec: number;
}

function readProc(pid: string, file: string): string | undefined {
	try {
		return readFileSync(`/proc/${pid}/${file}`, "utf8");
	} catch {
		return undefined;
	}
}

/** 扫出"没人管且跑了很久"的 qoder daemon；纯读取，不做任何 kill */
export function findOrphanDaemons(minAgeSec = 3600): OrphanDaemon[] {
	let pids: string[];
	try {
		pids = readdirSync("/proc").filter((entry) => /^\d+$/.test(entry));
	} catch {
		return [];
	}
	const found: OrphanDaemon[] = [];
	for (const pid of pids) {
		const cmdline = readProc(pid, "cmdline")?.replace(/\0/g, " ").trim();
		if (!cmdline || !/qoderclicn/.test(cmdline)) continue;
		const stat = readProc(pid, "stat");
		if (!stat) continue;
		// stat: pid (comm) state ppid ...；comm 里可能有空格，取最后一个 ')' 之后
		const tail = stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/);
		const ppid = Number(tail[1]);
		if (ppid !== 1) continue;
		const rssPages = Number(tail[21] ?? 0);
		const startTicks = Number(tail[19] ?? 0);
		const uptimeSec = Number((readProc("self", "stat") ? readFileSync("/proc/uptime", "utf8").split(" ")[0] : "0") || 0);
		const elapsedSec = Math.max(0, Math.round(uptimeSec - startTicks / 100));
		if (elapsedSec < minAgeSec) continue;
		found.push({ pid: Number(pid), rssMb: Math.round((rssPages * 4096) / 1024 / 1024), elapsedSec });
	}
	return found;
}

export interface ReapResult {
	killed: number;
	freedMb: number;
	skipped: number;
}

export function reapOrphanDaemons(dryRun = false): ReapResult {
	const orphans = findOrphanDaemons();
	let killed = 0;
	let freedMb = 0;
	for (const orphan of orphans) {
		if (dryRun) continue;
		const result = spawnSync("kill", ["-9", String(orphan.pid)], { encoding: "utf8", timeout: 5000 });
		if (result.status === 0) {
			killed += 1;
			freedMb += orphan.rssMb;
		}
	}
	return { killed: killed || 0, freedMb, skipped: dryRun ? orphans.length : orphans.length - killed };
}
