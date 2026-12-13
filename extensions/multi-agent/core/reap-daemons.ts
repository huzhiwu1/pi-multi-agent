/**
 * 回收孤儿 daemon：qoder SDK 起的 daemon 由 Pi 在会话结束时 shutdown；
 * 但 Pi 被强杀（本轮就是：并行派发把系统压垮）时没人收尾，它们会以 ppid=1 的形式留好几天。
 * 实测这台机器上挂了 4 个 5~8 天的 qoderclicn，合计约 1.7GB，占掉本就不多的可用内存。
 *
 * 两档判据，故意不同宽严：
 * - registry 档（`autoReapable`）：core/daemon-registry.ts 里有记录，owner Pi 已退出、
 *   daemon 启动标识对得上、父进程是那个死掉的 Pi 或 1。只有这一档允许**无人确认**就回收。
 * - heuristic 档：没登记（本次修复之前泄漏的那些）的老 daemon，只凭 ppid==1 + 裸 cmdline + 年龄。
 *   认不出主人是谁 → 可能是别的 bot 在用 → 只在人敲了 /agent cleanup --yes 后才动。
 * 两档都在发信号前再核一次启动标识：pid 会被复用，只凭 pid 杀过错终端（I-004 同源坑）。
 *
 * 边界：只读 /proc + 发信号；登记的读写在 core/daemon-registry.ts，启动/收尾在 bridge/sdk-qoder.ts。
 */
import { readdirSync, readFileSync } from "node:fs";
import { processAlive, processStart } from "./sys.js";
import { listDaemons, REGISTRY_INSTANCE_ID, type DaemonRecord } from "./daemon-registry.js";

export type OrphanBasis = "registry" | "ppid1";

export interface OrphanDaemon {
	pid: number;
	rssMb: number;
	elapsedSec: number;
	/** 这条结论是靠登记对上的，还是只靠"没爹且很老" */
	basis: OrphanBasis;
	/** 允许无人确认就回收吗——只有 registry 档为 true */
	autoReapable: boolean;
	/** 给人看的一句话依据 */
	reason: string;
	/** 扫描那一刻的启动标识：发信号前必须拿它比对，否则 pid 被复用就会打到别人身上。 */
	processStart?: string;
}

/** /proc 里判孤儿要用的几项事实 */
export interface ProcRow {
	ppid: number;
	rssMb: number;
	elapsedSec: number;
	bare: boolean;
}

/** 判定要读的三样进程事实；测试用假实现，真机走下面那个 */
export interface ProcessFacts {
	/** 与 core/sys.ts 同名：启动标识（读不到返回 undefined，绝不能当成"匹配"） */
	start(pid: number): string | undefined;
	alive(pid: number): boolean | undefined;
	row(pid: number): ProcRow | undefined;
}

function readProc(pid: string, file: string): string | undefined {
	try {
		return readFileSync(`/proc/${pid}/${file}`, "utf8");
	} catch {
		return undefined;
	}
}

/** `qoderclicn` 后面不跟任何参数 = SDK startDaemon 拉起的常驻 daemon；带 -p 的跑单会自己退出 */
/**
 * "我们的裸 daemon" 判定：可执行的最后一段是 qoderclicn，其余词只能是 `--sdk`
 * （以及 SDK 自己加的 `--dangerously-skip-permissions`）。
 *
 * 早先要求"命令行只有一个词"，但 SDK 实际起的是
 *   qoderclicn --dangerously-skip-permissions --sdk
 * 于是 startDaemon 之后的 pid 差集永远匹配不上 → 登记表从来没写过（实测 daemon-registry.json 不存在），
 * 启动回收也就永远没有依据。这里放宽到"只允许参数形式的附加词"，交互式/别的用法仍被排除。
 */
export function isBareQoder(cmdline: string | undefined): boolean {
	const words = (cmdline ?? "").split("\0").filter(Boolean);
	if (!words.length) return false;
	if (!/qoderclicn$/.test(words[0])) return false;
	// 判定"SDK daemon"而不是交互式会话：SDK 起的一定带 `--sdk`
	// （实测：`qoderclicn --dangerously-skip-permissions --sdk`；交互式没有 --sdk）。
	// 早先要求"只有一个词"，结果 SDK daemon 永远识别不到 → 登记表从来没写过，启动回收也就无从谈起。
	return words.includes("--sdk");
}

function procRow(pid: string): ProcRow | undefined {
	const stat = readProc(pid, "stat");
	if (!stat) return undefined;
	// stat: pid (comm) state ppid ...；comm 里可能有空格，取最后一个 ')' 之后
	const tail = stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/);
	const uptimeSec = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0] || 0);
	return {
		ppid: Number(tail[1]),
		rssMb: Math.round((Number(tail[21] ?? 0) * 4096) / 1024 / 1024),
		elapsedSec: Math.max(0, Math.round(uptimeSec - Number(tail[19] ?? 0) / 100)),
		bare: isBareQoder(readProc(pid, "cmdline")),
	};
}

export const procFacts: ProcessFacts = {
	start: (pid) => processStart(pid),
	alive: (pid) => processAlive(pid),
	row: (pid) => procRow(String(pid)),
};

function qoderPids(): string[] {
	try {
		return readdirSync("/proc").filter((entry) => /^\d+$/.test(entry) && /qoderclicn/.test(readProc(entry, "cmdline") ?? ""));
	} catch {
		return [];
	}
}

/** bridge 起 daemon 前后各取一次，差集就是新 daemon 的 pid（SDK 不暴露 pid） */
export function bareQoderPids(): Set<number> {
	return new Set(
		qoderPids()
			.filter((pid) => procRow(pid)?.bare)
			.map(Number),
	);
}

/** 登记里的 owner 是不是已经换成别的进程（退出、或 pid 被复用） */
function ownerGone(record: DaemonRecord, facts: ProcessFacts): boolean {
	if (facts.alive(record.ownerPid) === false) return true;
	return facts.start(record.ownerPid) !== record.ownerProcessStart;
}

/** 按登记判孤儿：三条都满足才算，任何一条读不到就放弃（不确定 ≠ 可回收） */
export function orphansFromRecords(records: DaemonRecord[], minAgeSec: number, facts: ProcessFacts = procFacts): OrphanDaemon[] {
	const out: OrphanDaemon[] = [];
	for (const record of records) {
		const row = facts.row(record.pid);
		// 进程本身或启动标识对不上：可能已退出，也可能 pid 被复用，一律不碰
		if (!row || facts.start(record.pid) !== record.processStart) continue;
		if (row.elapsedSec < minAgeSec) continue;
		// `/reload` 遗留：同一个 OS 进程、但登记来自上一个模块实例（老记录没有 instanceId，
		// 而只有本进程会写 ownerPid=自己，所以缺省也归这一类）。这种情况 owner 永远"活着"，
		// 靠 ownerGone 永远收不到；但它是**我们自己的**残留，回收不会碰到另一个 Pi 的 daemon。
		const previousInstance = record.ownerPid === process.pid && record.instanceId !== REGISTRY_INSTANCE_ID;
		if (!ownerGone(record, facts) && !previousInstance) continue;
		// 父进程还活着、又不是登记里那个 owner → 有别的东西在管它，不算我们的孤儿
		if (row.ppid !== 1 && row.ppid !== record.ownerPid && facts.alive(row.ppid) === true) continue;
		out.push({
			pid: record.pid,
			rssMb: row.rssMb,
			elapsedSec: row.elapsedSec,
			basis: "registry",
			autoReapable: true,
			reason: previousInstance
				? "本进程上一个模块实例（/reload）遗留的 daemon，owner pid 仍活着但已不再属于当前实例"
				: `登记的 owner Pi(pid=${record.ownerPid}) 已退出，父进程=${row.ppid}`,
		});
	}
	return out;
}

/**
 * 本进程的子 daemon、但**不是当前模块实例登记的** → 上一个模块实例（/reload）遗留。
 *
 * 为什么要这条：/reload 前起的那批 daemon 往往**连登记都没有**（老版本注册失败/注册前就 reload），
 * 于是既不在 registry 档（没有记录），也不在 heuristic 档（ppid 是本进程而不是 1）——
 * 两档都够不到，就一直挂着（现场：一个 Pi 名下 19 个）。
 * 60s 下限避开注册竞态：`startDaemon` 成功后才写登记，刚起的那个可能还来不及登记。
 */
export function isReloadedChildDaemon(row: ProcRow | undefined, pid: number, registeredNow: ReadonlySet<number>): boolean {
	return !!row?.bare && row.ppid === process.pid && !registeredNow.has(pid) && row.elapsedSec >= 60;
}

/** 扫出"没人管且跑够了年纪"的 qoder daemon；纯读取，不做任何 kill */
export function findOrphanDaemons(minAgeSec = 3600, records: DaemonRecord[] = listDaemons()): OrphanDaemon[] {
	const byPid = new Map<number, OrphanDaemon>();
	for (const entry of orphansFromRecords(records, minAgeSec)) byPid.set(entry.pid, entry);
	// 当前实例登记过的 daemon：它们的 ppid 也是本进程，必须排除
	const registeredNow = new Set(records.filter((record) => record.instanceId === REGISTRY_INSTANCE_ID).map((record) => record.pid));
	for (const pid of qoderPids()) {
		const row = procRow(pid);
		if (isReloadedChildDaemon(row, Number(pid), registeredNow)) {
			byPid.set(Number(pid), {
				pid: Number(pid),
				rssMb: row!.rssMb,
				elapsedSec: row!.elapsedSec,
				basis: "registry",
				autoReapable: true,
				reason: "本进程上一个模块实例（/reload）遗留的子 daemon（连登记都没有，两档原本都够不到）",
			});
			continue;
		}
		// 只碰裸 daemon：带参数的 qoderclicn 是别人的跑单，杀了就是打断别人的活
		if (!row?.bare || row.ppid !== 1 || row.elapsedSec < minAgeSec) continue;
		const numeric = Number(pid);
		if (byPid.has(numeric)) continue;
		byPid.set(numeric, {
			pid: numeric,
			rssMb: row.rssMb,
			elapsedSec: row.elapsedSec,
			basis: "ppid1",
			autoReapable: false,
			reason: "无登记，只凭 ppid=1 + 裸 qoderclicn 判定；可能是别的 bot 在用",
		});
	}
	return [...byPid.values()].sort((a, b) => b.elapsedSec - a.elapsedSec);
}

export interface ReapResult {
	killed: number;
	freedMb: number;
	skipped: number;
	/** SIGTERM 之后没走掉、被补 SIGKILL 的个数 */
	forced?: number;
}

/** 发信号前最后一道核对：启动标识必须和扫描时一致 */
function signal(pid: number, expectedStart: string | undefined, sig: NodeJS.Signals): boolean {
	if (expectedStart === undefined || processStart(pid) !== expectedStart) return false;
	try {
		process.kill(pid, sig);
		return true;
	} catch {
		return false;
	}
}

/** 同步版只发 SIGTERM；killed 数的是"成功投递信号"，skipped 包含核对没过与打不到的 */
function reapSet(entries: OrphanDaemon[], dryRun: boolean): ReapResult {
	let killed = 0;
	let freedMb = 0;
	for (const entry of entries) {
		if (dryRun) continue;
		// 必须用**扫描时**记下的身份比对：现读一次再和它自己比，等于永远相等——
		// pid 在扫描与发信号之间被复用时会打到无关进程上（评审 set1 high，实测可构造）。
		const startAtScan = entry.processStart ?? processStart(entry.pid);
		if (signal(entry.pid, startAtScan, "SIGTERM")) {
			killed += 1;
			freedMb += entry.rssMb;
		}
	}
	return { killed, freedMb, skipped: entries.length - killed };
}

/**
 * 回收 + 补刀：5s 还没走掉才 SIGKILL——宁可慢一点，也别把 daemon 的半写状态留在盘上。
 * 补刀按 SIGTERM 那一刻记下的标识再核一次，pid 中途被复用就打不到别人身上。
 */
async function reapAndWait(entries: OrphanDaemon[]): Promise<ReapResult> {
	const starts = new Map(entries.map((entry) => [entry.pid, processStart(entry.pid)]));
	const result = reapSet(entries, false);
	await new Promise((resolve) => setTimeout(resolve, 5_000));
	result.forced = 0;
	for (const entry of entries) {
		if (processAlive(entry.pid) !== true) continue;
		if (signal(entry.pid, starts.get(entry.pid), "SIGKILL")) result.forced += 1;
	}
	return result;
}

/** 只回收登记对得上的孤儿（owner Pi 确认已退出）；启动自愈专用，人工 --yes 才走全量 */
export function reapRegisteredOrphans(minAgeSec = 0): ReapResult {
	return reapSet(
		findOrphanDaemons(minAgeSec).filter((entry) => entry.autoReapable),
		false,
	);
}

export async function reapOrphansOnStartup(minAgeSec = 0): Promise<ReapResult> {
	return reapAndWait(findOrphanDaemons(minAgeSec).filter((entry) => entry.autoReapable));
}

export function reapOrphanDaemons(dryRun = false): ReapResult {
	return reapSet(findOrphanDaemons(), dryRun);
}

export async function reapOrphanDaemonsConfirming(dryRun = false): Promise<ReapResult> {
	const entries = findOrphanDaemons();
	if (dryRun) return reapSet(entries, true);
	return reapAndWait(entries);
}
