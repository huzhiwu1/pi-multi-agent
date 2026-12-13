/**
 * 保留期（P2 已定：进度日志 7 天）。
 *
 * 为什么必须有：上游 `main.jsonl` **不压缩**（pi-durable spec §11.3），所以保留只能靠"按天换根 +
 * 删过期根"。这也解释了为什么存储根长成 `<owner>/<YYYY-MM-DD>`。
 *
 * 边界：只删**看起来像日期**的子目录，且要求名字能解析成合法日期——防止 `PI_MULTI_AGENT_ORCHESTRATION_DIR`
 * 指到一个混着别的数据的目录时误删。过程事实过期可丢，但终态先由 archiveDay 永久归档；
 * **保留当天与未来天**（时钟回拨时不至于把正在用的根删掉）。
 */
import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { archiveDay } from "./archive.js";

const DAY_MS = 86_400_000;

export interface PruneResult {
	readonly removed: string[];
	readonly kept: number;
	readonly bytes: number;
}

function sizeOf(dir: string): number {
	let total = 0;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		try {
			if (entry.isDirectory()) total += sizeOf(path);
			else total += statSync(path).size;
		} catch {
			/* 单文件读不到就跳过：保留期清理不该因为一个坏文件整体失败 */
		}
	}
	return total;
}

/** 只认 `YYYY-MM-DD` 且能解析成合法日期的目录名。 */
export function isDayDir(name: string): boolean {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(name)) return false;
	const parsed = Date.parse(`${name}T00:00:00Z`);
	return Number.isFinite(parsed);
}

/**
 * 先归档再删日目录。归档读取、追加或 fsync 任一失败都走 catch 保留源目录：
 * 占盘可以下次再清，没持久化的终态随 rmSync 删掉就无法恢复。
 */
export async function pruneOrchestrationRoots(root: string, options: { days: number; now?: number }): Promise<PruneResult> {
	const now = options.now ?? Date.now();
	const cutoff = now - options.days * DAY_MS;
	const removed: string[] = [];
	let kept = 0;
	let bytes = 0;
	let entries;
	try {
		entries = readdirSync(root, { withFileTypes: true });
	} catch {
		return { removed, kept, bytes }; // 根还不存在：没有可清的
	}
	for (const entry of entries) {
		if (!entry.isDirectory() || !isDayDir(entry.name)) continue;
		const path = join(root, entry.name);
		// 用目录名（而不是 mtime）判过期：mtime 会被"今天还在写"改成今天，那样永远删不掉旧数据。
		const day = Date.parse(`${entry.name}T00:00:00Z`);
		if (day >= cutoff) {
			kept += 1;
			continue;
		}
		const size = sizeOf(path);
		try {
			await archiveDay(root, path);
			rmSync(path, { recursive: true, force: true });
			removed.push(entry.name);
			bytes += size;
		} catch {
			/* 删不掉就留着：下次启动会再试，不能因为它阻塞会话 */
		}
	}
	return { removed, kept, bytes };
}

export function retentionDays(env: NodeJS.ProcessEnv = process.env): number {
	const raw = Number(env.PI_MULTI_AGENT_RETENTION_DAYS ?? 7);
	return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 7;
}
