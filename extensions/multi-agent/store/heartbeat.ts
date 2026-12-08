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

export function refreshRunHeartbeat(runDir: string, currentPhase: RunPhase, line: string): RunPhase {
	let phase = currentPhase;
	try {
		const event = JSON.parse(line);
		if (event?.type === "turn.started" || event?.type === "assistant") phase = "thinking";
		if (event?.type === "item.started" && event.item?.type === "command_execution") phase = "tool";
		if (phase === "spawn") phase = "thinking";
	} catch {
		if (phase === "spawn") phase = "thinking";
	}
	beat(runDir, phase);
	return phase;
}
