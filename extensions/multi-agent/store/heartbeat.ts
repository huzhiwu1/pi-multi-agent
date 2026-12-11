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
 * 从一条已落盘的事件推出相位。
 *
 * 为什么改这一处（2026-12-11 实测）：旧实现读 `event.type`，而 events.jsonl 里写的是
 * `kind` —— `event.type` 恒为 undefined，两个判定永不成立，相位永远落到兜底的
 * `thinking`。也就是说这条映射**对 codex 与 qoder 都是死代码**，不是"只支持 codex"。
 */
export function phaseForEvent(line: string): RunPhase | undefined {
	try {
		const event = JSON.parse(line) as { kind?: unknown };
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
	} catch {
		return undefined; // 半截行（崩溃）不该改变相位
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
