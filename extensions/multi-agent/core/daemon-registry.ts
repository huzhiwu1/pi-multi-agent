/**
 * daemon 登记表：记住"我们起过哪些裸 qoderclicn、是哪个 Pi 起的"。
 *
 * 为什么要落盘：Pi 被 SIGKILL / 终端关闭 / WSL 实例重启带走时不会执行任何收尾，内存里那份
 * daemon Map 跟着没了；下一任 Pi 只剩"ppid==1 而且很老"可猜，而猜错就等于把别的 bot 正在用的
 * daemon 杀掉。记下 pid + 启动标识 + owner，回收方才有依据回答"它的主人确实死了"。
 *
 * 边界：本模块只管记录的结构与读写，不扫 /proc、不判孤儿、不发信号（那些在 reap-daemons.ts）。
 * 契约：bridge/sdk-qoder.ts 在 startDaemon 成功后 register、shutdownAll 或启动失败时 unregister；
 *      core/reap-daemons.ts 只读不写。
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_DIR } from "./config.js";
import { atomicJson, processStart } from "./sys.js";

/**
 * 本模块实例的标识：每次模块加载唯一，`/reload` 会换。
 *
 * 为什么不能只用 `ownerPid + ownerProcessStart`：`/reload` 重建模块状态（内存里的 `daemons` Map 清空），
 * 但 daemon 进程与它的 owner pid 都没变 → 回收判据永远认为"主人还活着"，于是同一进程堆了 19 个 daemon
 * （I-078 P3，本机实测）。有了实例标识，"同一进程的上一个模块实例"与"另一个还活着的 Pi"就能分开——
 * 前者可回收，后者绝不许碰。
 */
export const REGISTRY_INSTANCE_ID = randomUUID();

/** 一次 startDaemon 的全部可核对信息；缺任一定位字段就不写登记（宁缺毋滥）。 */
export interface DaemonRecord {
	pid: number;
	/** daemon 自身的启动标识，回收时用它排除 pid 被复用 */
	processStart: string;
	profile: string;
	configDir?: string;
	/** 起它的那个 Pi：owner 死了才谈得上"孤儿" */
	ownerPid: number;
	/** 起它的那个**模块实例**（老记录没有；缺省 = 本进程上一个模块实例的遗留）。 */
	instanceId?: string;
	ownerProcessStart: string;
	startedAt: number;
}

export interface RegisterInput {
	pid: number;
	profile: string;
	configDir?: string;
}

export function registryPath(): string {
	return join(AGENT_DIR, "daemon-registry.json");
}

interface RegistryFile {
	schema: 1;
	entries: DaemonRecord[];
}

function validEntry(value: unknown): value is DaemonRecord {
	if (typeof value !== "object" || value === null) return false;
	const entry = value as Partial<DaemonRecord>;
	return (
		Number.isInteger(entry.pid) &&
		typeof entry.processStart === "string" &&
		Number.isInteger(entry.ownerPid) &&
		typeof entry.ownerProcessStart === "string" &&
		typeof entry.profile === "string"
	);
}

/**
 * 读登记。**任何**读不到/解不开/结构不对都返回空数组：
 * 登记文件坏掉的后果只能是"我们不再自动回收"，绝不能是"判定变成不确定就乱杀"。
 */
export function listDaemons(path = registryPath()): DaemonRecord[] {
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch {
		return [];
	}
	try {
		const parsed = JSON.parse(raw) as Partial<RegistryFile>;
		return Array.isArray(parsed?.entries) ? parsed.entries.filter(validEntry) : [];
	} catch {
		return [];
	}
}

/**
 * 读-改-写整体是同步的，单进程内不会交错，所以这里不需要锁。
 * 跨进程（两个 Pi 同时起 daemon）可能丢一次更新：漏登记的后果只是那个 daemon 之后不享受
 * 自动回收、仍能被人工 /agent cleanup --yes 处理——比加一层文件锁划算。
 */
function save(entries: DaemonRecord[], path: string): void {
	// 顺手清掉进程已经不在了的记录：没有别的角色会回收这个文件，不清就只增不减。
	const alive = entries.filter((entry) => processStart(entry.pid) === entry.processStart);
	atomicJson(path, { schema: 1 satisfies 1, entries: alive } satisfies RegistryFile);
}

/** 登记一次成功的 startDaemon。启动标识拿不到就返回 false（不写半条记录，避免误判）。 */
export function registerDaemon(input: RegisterInput, path = registryPath()): boolean {
	const daemonStart = processStart(input.pid);
	const ownerStart = processStart(process.pid);
	if (!daemonStart || !ownerStart) return false;
	save(
		[
			...listDaemons(path).filter((entry) => entry.pid !== input.pid),
			{
				pid: input.pid,
				processStart: daemonStart,
				profile: input.profile,
				...(input.configDir ? { configDir: input.configDir } : {}),
				ownerPid: process.pid,
				ownerProcessStart: ownerStart,
				instanceId: REGISTRY_INSTANCE_ID,
				startedAt: Date.now(),
			},
		],
		path,
	);
	return true;
}

/** 我们主动关掉的 daemon 要留名：owner 已退出的记录靠 save() 清理，这里处理仍存活的。 */
export function unregisterDaemons(pids: number[], path = registryPath()): void {
	if (!pids.length) return;
	save(
		listDaemons(path).filter((entry) => !pids.includes(entry.pid)),
		path,
	);
}
