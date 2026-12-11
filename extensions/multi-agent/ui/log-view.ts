/**
 * `/codex log` 的时间线段落：阶段 / 心跳 / 最近工具调用。
 *
 * 为什么单独成模块：命令注册只该做路由与通知，渲染与容错留在可测的纯函数里。
 * 数据全部来自磁盘（events.jsonl + heartbeat.json），所以对已结束的 run 同样有效。
 *
 * 边界：只读。不解析 events 的正文（`message.delta` 只用于判断"有没有输出过"），
 * 也不从 tool.call 的入参反推改动文件——那不可靠（相对路径、shell 重定向）。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { IDLE_STALL_SEC } from "../core/config.js";
import { readHeartbeat } from "../store/heartbeat.js";

interface LogEvent {
	kind?: string;
	/** exec 路径写的是 codex 原始事件（字段 type + item.type），SDK 路径才是我们的 kind */
	type?: string;
	item?: { type?: string; command?: string; exit_code?: number };
	name?: string;
	summary?: string;
	ok?: boolean;
	ts?: number;
}

function readEvents(runDir: string, limit = 400): LogEvent[] {
	const path = join(runDir, "events.jsonl");
	if (!existsSync(path)) return [];
	const out: LogEvent[] = [];
	for (const line of readFileSync(path, "utf8").split("\n").slice(-limit)) {
		if (!line.trim()) continue;
		try {
			out.push(JSON.parse(line) as LogEvent);
		} catch {
			/* 崩溃可能留半截行：跳过，不让一行坏掉毁掉整段日志 */
		}
	}
	return out;
}

function age(ms: number): string {
	if (ms < 1000) return "刚刚";
	if (ms < 60_000) return `${Math.round(ms / 1000)}s 前`;
	if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m 前`;
	return `${Math.round(ms / 3_600_000)}h 前`;
}

export interface LogTimeline {
	lines: string[];
	/** 心跳是否已超过看门狗阈值（调用方可据此加警告）。 */
	stalled: boolean;
}

/**
 * 渲染时间线。`now` 可注入，便于用例断言"心跳 3 秒前"这种相对时间。
 */
export function renderLogTimeline(runDir: string, now = Date.now()): LogTimeline {
	const events = readEvents(runDir);
	const heartbeat = readHeartbeat(runDir);
	const lines: string[] = [];

	// 两种事件形状都要认：exec 路径的工具调用是 `item.completed` + `item.type === "command_execution"`
	// （字段 type），SDK 路径才是我们自己写的 `tool.call`（字段 kind）。
	// 只认 kind 会让 exec 用户看到"还没有工具调用记录"，而页脚明明数到了工具次数（实测）。
	interface ToolLine {
		at?: number;
		name: string;
		summary: string;
	}
	const toolCalls: ToolLine[] = [];
	for (const event of events) {
		if (event.kind === "tool.call") toolCalls.push({ at: event.ts, name: event.name ?? "?", summary: event.summary ?? "" });
		else if (event.item?.type === "command_execution" && (event.type === "item.completed" || event.type === "item.started"))
			toolCalls.push({ at: event.ts, name: "Bash", summary: event.item.command ?? "" });
	}
	const recentCalls = toolCalls.slice(-8);
	const hadOutput = events.some((event) => event.kind === "message.delta");

	if (heartbeat) {
		const idleMs = now - heartbeat.at;
		const stalled = idleMs > IDLE_STALL_SEC * 1000;
		lines.push(`阶段 ${heartbeat.phase} · 心跳 ${age(idleMs)}${stalled ? "（可能卡住）" : ""}`);
	} else if (events.length === 0) {
		lines.push("还没有事件记录（events.jsonl 为空或不存在）");
	} else {
		// 有事件但没心跳：老版本 run，或心跳写入失败。如实说明，不假装正常。
		lines.push("没有心跳记录（老版本 run，或心跳写入失败）");
	}

	if (recentCalls.length) {
		lines.push("", "最近工具调用（最多 8 条）");
		for (const call of recentCalls) {
			const at = call.at ? new Date(call.at).toLocaleTimeString("zh-CN", { hour12: false }) : "--:--:--";
			lines.push(`  ${at} ${call.name} ${call.summary}`.trimEnd());
		}
	} else if (events.length) {
		lines.push("", hadOutput ? "还没有工具调用记录（它在输出文字）" : "还没有工具调用记录");
	}

	const failed =
		events.filter((event) => event.kind === "tool.result" && event.ok === false).length +
		events.filter(
			(event) => event.item?.type === "command_execution" && typeof event.item.exit_code === "number" && event.item.exit_code !== 0,
		).length;
	if (failed) lines.push("", `工具失败 ${failed} 次`);
	return { lines, stalled: heartbeat ? now - heartbeat.at > IDLE_STALL_SEC * 1000 : false };
}
