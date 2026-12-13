/**
 * 跨天读取编排日志。
 *
 * 为什么需要：写入按天分目录（`<root>/<YYYY-MM-DD>`，上游 main.jsonl 不压缩，保留期只能靠换根），
 * 但读取此前**只打开当天的根**。后果有两类，都会让"日志是唯一真相"变成假话：
 *  1. 昨天开工、今天结算的 run，它的 intent 事实在昨天的目录里 → 今天折叠看不到 → 恢复判定失真。
 *  2. seq 链按天重启（折叠看不到旧事实，链尾为空 → 从 1 重新盖号）→ 跨天续跑会出现重复 seq。
 *
 * 做法：按天各开一个 storage（`openNodeJsonlStorage` 不带锁，安全），按日期升序扫描并拼接。
 * 归档文件（`archive.jsonl`）排在最前：它保存的是被压缩过的**历史终态**，时间上更早。
 *
 * 边界：只扫 `retentionDays()` 之内的日目录 + 归档；归档不存在时静默跳过（首次运行）。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { JournalEntry } from "./journal.js";
import { readAllJournalEntries } from "./journal-read.js";

/** 只认 `YYYY-MM-DD` 且能解析成合法日期的目录名（与 retention.ts 同一判据）。 */
function isDayDir(name: string): boolean {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(name)) return false;
	return Number.isFinite(Date.parse(`${name}T00:00:00Z`));
}

/** 归档文件名：固定放在根下，不是日目录，所以 prune 不会删它。 */
export const ARCHIVE_FILE = "archive.jsonl";

export interface DayRoot {
	readonly day: string;
	readonly path: string;
}

/**
 * 列出要读的日目录（按日期升序）。
 * 只反悔最近 `days` 天：更早的已经被归档压缩，读归档即可。
 */
export function recentDayRoots(root: string, days: number): DayRoot[] {
	let names: string[];
	try {
		names = readdirSync(root, { withFileTypes: true })
			.filter((entry) => entry.isDirectory() && isDayDir(entry.name))
			.map((entry) => entry.name);
	} catch {
		return []; // 根还不存在：没有可读的
	}
	names.sort();
	return names.slice(-Math.max(1, days)).map((day) => ({ day, path: join(root, day) }));
}

/**
 * 读归档里的历史事实。
 *
 * 为什么单独实现（不复用 storage API）：归档是我们自己的压缩格式（每行一条 `{kind,data}`），
 * 与上游的 commit log 格式无关；坏行跳过——归档坏了不该让整个观测面失明。
 */
export function readArchivedEntries(root: string): JournalEntry[] {
	const path = join(root, ARCHIVE_FILE);
	if (!existsSync(path)) return [];
	const out: JournalEntry[] = [];
	for (const line of readFileSync(path, "utf8").split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const parsed = JSON.parse(trimmed) as { kind?: unknown; data?: unknown };
			if (typeof parsed.kind === "string") out.push(parsed as JournalEntry);
		} catch {
			// 坏行跳过：归档是可重建的压缩产物，不值得为一行卡住整个读取
		}
	}
	return out;
}

/**
 * 跨天读取的**唯一入口**：归档 + 最近 N 天，按时间升序拼接。
 *
 * `openDay` 由调用方注入（port 用 `openNodeJsonlStorage`，测试用内存实现），
 * 这样本模块不必依赖上游 storage 类型，也不会把分页逻辑复制一份。
 */
export async function readEntriesAcrossDays(options: {
	/** 当前已打开的 storage 根（可能是按天目录，也可能是显式指定的固定目录）。 */
	root: string;
	days: number;
	conversationId: number;
	/** 当前已打开的 storage：必须**优先**读它，否则显式目录（测试/验收）会被完全跳过。 */
	current: (path: string) => Promise<unknown>;
	openDay: (path: string) => Promise<unknown>;
	context: unknown;
}): Promise<JournalEntry[]> {
	// 归档与日目录都挂在"父根"下；显式目录时父根就是它自己
	const parent = isDayDir(basename(options.root)) ? dirname(options.root) : options.root;
	const entries: JournalEntry[] = [...readArchivedEntries(parent)];
	const readOne = async (opened: unknown) => {
		const storage = opened;
		// storage.scanEntries 是上游的泛型方法，这里只用到它的"取一页"语义
		const scan = async (query: { conversationId: never; order: "ascending" }, limit: number, cursor: never) => {
			const call = (storage as { scanEntries: (...args: unknown[]) => Promise<unknown> }).scanEntries.bind(storage);
			const page = (await call(query, limit, cursor, options.context)) as {
				items: { kind?: unknown; data?: unknown }[];
				next?: unknown;
			};
			return { items: page.items.map((item) => ({ kind: String(item.kind ?? ""), data: item.data })), next: page.next };
		};
		entries.push(...(await readAllJournalEntries(scan, options.conversationId)));
	};
	await readOne(await options.current(options.root));
	for (const day of recentDayRoots(parent, options.days)) {
		if (day.path === options.root) continue; // 当前根已经在上面读过，别重复
		await readOne(await options.openDay(day.path));
	}
	return entries;
}
