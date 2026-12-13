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
import { DispatchEntry } from "./journal.js";
import { readAllJournalEntries } from "./journal-read.js";
import { retentionDays } from "./retention.js";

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
		// storage.scanEntries 是上游的泛型方法，这里只用到它的"取一页"语义；
		// conversationId/cursor 以 unknown 收下再原样传回（上游 branded 类型编译期不可见）
		const scan = async (query: { conversationId: unknown; order: "ascending" }, limit: number, cursor: unknown) => {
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

/**
 * 同步读端（B3 收口）：store 层的视图重建（job 列表 / steering 历史）是同步函数，
 * 拿不到 storage 打开器与 conversationId，只能直接解析 main.jsonl 的 commit 行。
 * 只认 `writes[].type==="entry"` 且 `value.kind==="orchestration.dispatch"` 的写：
 * conversation/document.create 等其它写一律跳过——我们只要派发事实。
 * 坏行跳过（观测视图不该因为一行损坏而失明），链完整性由 foldJournal 兜底判。
 */
function readCommitEntriesSync(path: string): JournalEntry[] {
	if (!existsSync(path)) return [];
	const out: JournalEntry[] = [];
	for (const line of readFileSync(path, "utf8").split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const commit = JSON.parse(trimmed) as { type?: unknown; writes?: unknown };
			if (commit.type !== "commit" || !Array.isArray(commit.writes)) continue;
			for (const write of commit.writes as { type?: unknown; value?: { kind?: unknown; data?: unknown } }[]) {
				if (write.type !== "entry" || write.value?.kind !== DispatchEntry.kind) continue;
				out.push({ kind: write.value.kind, data: write.value.data });
			}
		} catch {
			// 坏行跳过：与 readArchivedEntries 同一口径
		}
	}
	return out;
}

/**
 * 把一个编排根（owner 根 / 显式覆盖根）的全部派发事实读出来：归档 → 直挂 main.jsonl →
 * 最近 N 天的日目录，按时间升序。与 readEntriesAcrossDays 读同一批文件，只是同步形态。
 */
export function readJournalRootSync(root: string): JournalEntry[] {
	const entries = [...readArchivedEntries(root)];
	// 显式覆盖根不分天（paths.ts: orchestrationStorageRoot），main.jsonl 直接挂在根下
	entries.push(...readCommitEntriesSync(join(root, "main.jsonl")));
	for (const day of recentDayRoots(root, retentionDays())) {
		entries.push(...readCommitEntriesSync(join(day.path, "main.jsonl")));
	}
	return entries;
}

/**
 * 扫 base 下的所有编排根（每个 owner 一个子目录；base 自己直接含日目录时也算一个根）。
 * 为什么 store 层要扫全部：RUNS_DIR 里混着多个 cwd/仓库的 run，而日志按 owner 分根——
 * 只读一个根会漏掉别的仓库的派发，让 job 列表与成本统计静默变少。
 */
export function readAllJournalRootsSync(base: string): JournalEntry[] {
	const roots = new Set<string>();
	try {
		for (const entry of readdirSync(base, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			if (isDayDir(entry.name)) roots.add(base);
			else roots.add(join(base, entry.name));
		}
	} catch {
		return []; // base 不存在：没有可读的日志
	}
	if (roots.size === 0) roots.add(base); // base 本身就是根（显式覆盖指向它时）
	const out: JournalEntry[] = [];
	for (const root of roots) out.push(...readJournalRootSync(root));
	return out;
}
