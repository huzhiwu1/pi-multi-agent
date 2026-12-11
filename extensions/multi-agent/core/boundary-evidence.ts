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
import { appendFileSync, existsSync, readFileSync } from "node:fs";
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
export function reportHook(runDir: string, hasReport: boolean, failure?: string): void {
	appendBoundary(runDir, {
		kind: "report",
		ok: hasReport,
		// 失败时带上**原因**：只写"未收到 report.json"等于只说了一半（实测 SDK turn failed 那次）。
		detail: hasReport ? "report.json 已到达" : `未收到 report.json${failure ? `（${failure.slice(0, 160)}）` : ""}`,
		ts: Date.now(),
	});
}

function appendBoundary(runDir: string, hook: BoundaryHook): void {
	try {
		const logPath = join(runDir, "boundary-events.jsonl");
		appendFileSync(logPath, JSON.stringify(hook) + "\n");
	} catch {
		/* 取证失败不阻塞派发 */
	}
}

/** 读取证记录——读 JSONL，最近 20 条。 */
export function readBoundaryLog(runDir: string, limit = 200): BoundaryHook[] {
	try {
		const logPath = join(runDir, "boundary-events.jsonl");
		if (!existsSync(logPath)) return [];
		const lines = readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean);
		// 逐行容错：崩溃可能留半截行，一行坏不该让整份证据变成"读不到"——
		// 那恰好在最需要取证的时候失灵（评审 P1）。
		const out: BoundaryHook[] = [];
		// 窗口 200 条（原 20）：一次派发的边界事件通常 3~6 条，20 条在多 attempt +
		// 重试时会把**首因**（最早的 spawn 失败）挤出窗口 —— 评审 P2。
		// 仍保留上界（证据文件只增不减，全读会拖慢页面渲染）。
		for (const line of lines.slice(-limit)) {
			try {
				out.push(JSON.parse(line) as BoundaryHook);
			} catch {
				/* 坏行跳过 */
			}
		}
		return out;
	} catch {
		return [];
	}
}
