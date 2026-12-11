import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type RunPhase = "spawn" | "thinking" | "tool" | "finalizing" | "ended";
export interface RunHeartbeat {
	phase: RunPhase;
	at: number;
	pid?: number;
	detail?: string;
}

const phases = new Set<RunPhase>(["spawn", "thinking", "tool", "finalizing", "ended"]);

export function beat(runDir: string, phase: RunPhase, detail?: string): void {
	const path = join(runDir, "heartbeat.json");
	const staging = `${path}.${randomUUID()}.tmp`;
	const heartbeat: RunHeartbeat = {
		phase,
		at: Date.now(),
		pid: process.pid,
		...(detail ? { detail: detail.slice(0, 200) } : {}),
	};
	mkdirSync(runDir, { recursive: true });
	try {
		writeFileSync(staging, JSON.stringify(heartbeat), { flag: "wx", mode: 0o600, flush: true });
		renameSync(staging, path);
	} finally {
		rmSync(staging, { force: true });
	}
}

export function readHeartbeat(runDir: string): RunHeartbeat | undefined {
	try {
		const value = JSON.parse(readFileSync(join(runDir, "heartbeat.json"), "utf8"));
		if (!phases.has(value?.phase) || !Number.isFinite(value.at)) return undefined;
		return {
			phase: value.phase,
			at: value.at,
			...(Number.isSafeInteger(value.pid) && value.pid > 0 ? { pid: value.pid } : {}),
			...(typeof value.detail === "string" ? { detail: value.detail } : {}),
		};
	} catch {
		return undefined;
	}
}

/**
 * 从一条已落盘的事件推出相位。**两种事件形状都要认**（实测）：
 *
 * - SDK 传输（qoder / sdk-codex）：写的是我们的 AgentEvent，字段是 `kind`
 * - exec 传输：写的是 codex CLI 的**原始 stdout JSON**，字段是 `type`（thread.started / item.started …）
 *
 * 旧实现只认 `type`，所以 SDK 路径永远落到兜底 `thinking`；反过来只认 `kind` 又会把
 * exec 路径的相位判定弄坏（`runner-heartbeat.test.ts` 当场抓到：observed phases 只剩 spawn、tool）。
 * 因此这里按形状分流，而不是选一个。
 */
export function phaseForEvent(line: string): RunPhase | undefined {
	let event: { kind?: unknown; type?: unknown; item?: { type?: unknown } };
	try {
		event = JSON.parse(line) as typeof event;
	} catch {
		return undefined; // 半截行（崩溃）不该改变相位
	}
	if (typeof event.kind === "string") {
		switch (event.kind) {
			case "session.started":
				return "spawn";
			case "turn.started":
			case "thinking.delta":
			case "message.delta":
			case "message.completed":
				return "thinking";
			case "tool.call":
			case "tool.result":
				return "tool";
			case "turn.finished":
				return "finalizing";
			default:
				return undefined;
		}
	}
	// exec：codex CLI 原始事件
	switch (event.type) {
		case "thread.started":
			return "spawn";
		case "turn.started":
		case "item.started":
		case "item.updated":
			return event.item?.type === "command_execution" ? "tool" : "thinking";
		case "item.completed":
			return event.item?.type === "command_execution" ? "tool" : "thinking";
		case "turn.completed":
		case "turn.failed":
			return "finalizing";
		default:
			return undefined;
	}
}

/**
 * 收工相位：attempt 结束时落 `ended`。
 * 为什么需要单独一个函数：meta 已经是 completed 时 heartbeat 可能还停在 finalizing，
 * `/codex log` 就看起来像"还在跑"（同事真机实测）。观测失败一律吞掉。
 */
export function beatEnded(runDir: string, detail = "attempt finished"): void {
	try {
		beat(runDir, "ended", detail);
	} catch {
		/* 观测失败不影响结果 */
	}
}

export function refreshRunHeartbeat(runDir: string, currentPhase: RunPhase, line: string): RunPhase {
	const phase = phaseForEvent(line) ?? currentPhase;
	try {
		beat(runDir, phase);
	} catch {
		/* 观测失败不能拖垮派发：心跳写不进去就跳过这一次 */
	}
	return phase;
}
