/**
 * 三个自动取证钩子——**不在派发热路径上**，只写元信息。
 *
 * 为什么需要（ISSUES 2026-12-11 的五次"MCP 起不来 + 四轮猜 + stderr 被吞"的教训）：
 * spawn / connect / report 三个边界是 agent 外部世界的出入口。V3 只有"回执里有没有提到"这一个
 * 诊断手段——回执没提就只能靠猜。四个不变量之二："边界处必须留痕"。
 *
 * 三个钩子都在框架层——不是"记得加"，是不用加：orchestrator 在 spawn 之前调、connect 之后调、report 到达时调。
 * 失败不抛错：取证失败不阻塞派发（派发本身的成败更重要）。
 *
 * 边界：只写 meta.json 的 `boundary` 命名空间；不与 report.json / receipt.json 重叠。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

interface BoundaryHook {
	kind: "spawn" | "connect" | "report";
	ok: boolean;
	detail: string;
	ts: number;
}

/**
 * 派生 spawn 钩子。传进来的 stderr 是**已经截断**的（调用方在 hook 之前做截断，不在钩子内部做
 * 以保持钩子无副作用）。
 */
export function spawnHook(runDir: string, stderrSnippet: string, exitCode: number | null, elapsedMs: number): void {
	const ok = exitCode === 0;
	appendBoundary(runDir, {
		kind: "spawn",
		ok,
		detail: ok
			? `exit 0 in ${elapsedMs}ms`
			: `exit ${exitCode} in ${elapsedMs}ms${stderrSnippet ? ` · ${stderrSnippet.slice(0, 200)}` : ""}`,
		ts: Date.now(),
	});
}

/**
 * 派生 connect 钩子——把 MCP server 列表与 meta.mcpServers 对账。
 * `expected` 来自派发时写入的 `meta.mcpServers`；`actual` 来自本轮 mcp_list 结果。
 */
export function connectHook(runDir: string, expected: string[], actual: string[]): void {
	const missing = expected.filter((name) => !actual.includes(name));
	const ok = missing.length === 0;
	appendBoundary(runDir, {
		kind: "connect",
		ok,
		detail: ok
			? `全部连通：${actual.join(", ")}`
			: `断开：${missing.join(", ")}（预期 ${expected.join(", ")}，实际 ${actual.join(", ")}）`,
		ts: Date.now(),
	});
}

/** 派生 report 钩子：report.json 到达时的结构完整性。 */
export function reportHook(runDir: string, hasReport: boolean): void {
	appendBoundary(runDir, {
		kind: "report",
		ok: hasReport,
		detail: hasReport ? "report.json 已到达" : "未收到 report.json",
		ts: Date.now(),
	});
}

function appendBoundary(runDir: string, hook: BoundaryHook): void {
	try {
		const metaPath = join(runDir, "meta.json");
		let meta: Record<string, unknown> = {};
		if (existsSync(metaPath)) {
			try {
				meta = JSON.parse(readFileSync(metaPath, "utf8"));
			} catch {
				meta = {};
			}
		}
		const boundary = (meta.boundary as Record<string, unknown> | undefined) ?? {};
		const list = (boundary.events as BoundaryHook[]) ?? [];
		writeFileSync(metaPath, JSON.stringify({ ...meta, boundary: { ...boundary, events: [...list.slice(-19), hook] } }, null, 2));
	} catch {
		/* 取证失败不阻塞派发 */
	}
}

/** 读取证记录（给人看用）。20 条的窗口已经够回溯最近一次完整派发。 */
export function readBoundaryLog(runDir: string): BoundaryHook[] {
	try {
		const meta = JSON.parse(readFileSync(join(runDir, "meta.json"), "utf8"));
		return (meta?.boundary?.events as BoundaryHook[]) ?? [];
	} catch {
		return [];
	}
}
