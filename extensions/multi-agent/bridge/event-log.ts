import { appendFileSync, createWriteStream, readdirSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { MAX_EVENT_SEGMENTS, MAX_RUN_BYTES } from "../core/config.js";

const truncationMarker = `{"type":"pi.truncated","note":"events 超过 ${MAX_RUN_BYTES} 字节且已用满 ${MAX_EVENT_SEGMENTS} 段，更早的分段已丢弃"}\n`;

export interface EventLogContext {
	a: { runDir: string };
	result: { truncated?: boolean };
	eventBytes: number;
	eventSegments: number;
	eventStream?: ReturnType<typeof createWriteStream>;
}

/**
 * 事件落盘：**滚动分段**而不是停止记录。
 *
 * 旧行为：`events.jsonl` 到 512KB 就写一条 pi.truncated 然后再也不写，
 * 排障时只能看到前半段（真实踩过：一次 900s 超时的 run，后半段证据全没了）。
 * 新行为：到上限把当前段重命名成 `events.<n>.jsonl` 再开新段；
 * 段数超过 MAX_EVENT_SEGMENTS 才丢最老的，并明确标注"更早分段已丢弃"。
 */
/**
 * 给事件补一层时间戳。
 *
 * 现场（2026-12-10）：qoder 的 run 面板显示"静默 137s"，事后想核对"到底哪一段没输出"，
 * 结果 `events.jsonl` 里 qoder 的事件**没有 ts**——只能靠文件 mtime，一次只能看一个点。
 * 补在落盘这一处（两个传输都经过它），而不是让每个生产者各写一遍。
 */
function withTimestamp(line: string): string {
	if (!line.startsWith("{")) return line;
	try {
		const parsed = JSON.parse(line) as Record<string, unknown>;
		if (typeof parsed.ts === "number") return line;
		parsed.ts = Date.now();
		return JSON.stringify(parsed);
	} catch {
		return line;
	}
}

export function writeRunEvent(context: EventLogContext, line: string): void {
	if (context.result.truncated) return;
	line = withTimestamp(line);
	const runDir = context.a.runDir;
	const bytes = Buffer.byteLength(line) + 1;
	if (context.eventBytes + bytes > MAX_RUN_BYTES && context.eventBytes > 0) {
		rotateEvents(context, runDir);
	}
	// 单行本身就超上限（巨型 JSON）：只能真的截断，并如实标记
	if (bytes > MAX_RUN_BYTES) {
		context.result.truncated = true;
		try {
			// 给标记留位，否则写进去就超限（按字节截，不按字符）
			const budget = MAX_RUN_BYTES - Buffer.byteLength(truncationMarker) - 2;
			appendFileSync(join(runDir, "events.jsonl"), `${Buffer.from(line).subarray(0, Math.max(0, budget)).toString("utf8")}\n`);
			appendFileSync(join(runDir, "events.jsonl"), truncationMarker);
		} catch {
			/* 落盘失败即停写 */
		}
		return;
	}
	context.eventBytes += bytes;
	try {
		appendFileSync(join(runDir, "events.jsonl"), `${line}\n`);
	} catch {
		context.result.truncated = true;
	}
}

/** 盘上已有的最大段号（没有则 0）。读不到目录时按 0：轮转本身还有 try/catch 兜底。 */
function highestSegment(runDir: string): number {
	try {
		let max = 0;
		for (const name of readdirSync(runDir)) {
			const matched = /^events\.(\d+)\.jsonl$/.exec(name);
			if (matched) max = Math.max(max, Number(matched[1]));
		}
		return max;
	} catch {
		return 0;
	}
}

function rotateEvents(context: EventLogContext, runDir: string): void {
	try {
		context.eventStream?.end();
		context.eventStream = undefined;
		// 段号必须从**盘上已有的**继续：同一 runDir 会被重试/续跑复用，从 1 重新数会把上一次的
		// `events.1.jsonl` 直接覆盖掉（评审 set4 medium：遥测静默丢失）。
		const segment = Math.max(context.eventSegments, highestSegment(runDir)) + 1;
		context.eventSegments = segment;
		renameSync(join(runDir, "events.jsonl"), join(runDir, `events.${segment}.jsonl`));
		context.eventBytes = 0;
		// 段数超限：删掉最老的，并留一条可检索的标记
		const oldest = segment - MAX_EVENT_SEGMENTS;
		if (oldest > 0) {
			try {
				unlinkSync(join(runDir, `events.${oldest}.jsonl`));
				context.result.truncated = context.result.truncated || false;
				appendFileSync(join(runDir, "events.jsonl"), truncationMarker);
			} catch {
				/* 已不存在 */
			}
		}
	} catch {
		// 轮转失败就退回旧行为：停写并标记
		context.result.truncated = true;
	}
}
