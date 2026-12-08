import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface RunCheckpoint {
	lastPhase: string;
	lastToolCall: string;
	filesTouched: string[];
	attempts: number;
}

export function readCheckpoint(runDir: string): RunCheckpoint | undefined {
	try {
		const value = JSON.parse(readFileSync(join(runDir, "checkpoint.json"), "utf8"));
		if (
			typeof value?.lastPhase !== "string" ||
			typeof value.lastToolCall !== "string" ||
			!Array.isArray(value.filesTouched) ||
			!value.filesTouched.every((file: unknown) => typeof file === "string") ||
			!Number.isSafeInteger(value.attempts) ||
			value.attempts < 0
		)
			return undefined;
		return value as RunCheckpoint;
	} catch {
		return undefined;
	}
}

export function updateCheckpoint(
	runDir: string,
	update: { lastPhase: string; lastToolCall?: string; filesTouched?: string[]; attempts?: number },
): RunCheckpoint {
	const previous = readCheckpoint(runDir);
	const checkpoint: RunCheckpoint = {
		lastPhase: update.lastPhase,
		lastToolCall: update.lastToolCall ?? previous?.lastToolCall ?? "",
		filesTouched: [...new Set([...(previous?.filesTouched ?? []), ...(update.filesTouched ?? [])])].slice(-100),
		attempts: Math.max(previous?.attempts ?? 0, update.attempts ?? 0),
	};
	const path = join(runDir, "checkpoint.json");
	const staging = `${path}.${randomUUID()}.tmp`;
	mkdirSync(runDir, { recursive: true });
	try {
		writeFileSync(staging, JSON.stringify(checkpoint, null, 2), { flag: "wx", mode: 0o600, flush: true });
		renameSync(staging, path);
	} finally {
		rmSync(staging, { force: true });
	}
	return checkpoint;
}

export function recordToolCheckpoint(runDir: string, phase: string, command: string): void {
	const filesTouched = command.match(/(?:^|\s)(?:\.?\.?\/)?[\w./-]+\.[\w-]+/g)?.map((file) => file.trim()) ?? [];
	updateCheckpoint(runDir, { lastPhase: phase, lastToolCall: command.slice(0, 300), filesTouched, attempts: 1 });
}

export function checkpointSummary(checkpoint: RunCheckpoint): string {
	const touched = checkpoint.filesTouched.length ? checkpoint.filesTouched.join(", ") : "无可确认的文件路径";
	const lastTool = checkpoint.lastToolCall ? `；最后工具调用：${checkpoint.lastToolCall}` : "";
	return `上次已完成：阶段 ${checkpoint.lastPhase}；涉及文件：${touched}${lastTool}。不要重做已完成的工作。`;
}

export function prependCheckpointSummary(prompt: string, checkpoint: RunCheckpoint | undefined): string {
	return checkpoint ? `${checkpointSummary(checkpoint)}\n\n${prompt}` : prompt;
}

export function prepareCheckpointPrompts(prompt: string, continuation: string, checkpoint: RunCheckpoint | undefined) {
	return {
		prompt: prependCheckpointSummary(prompt, checkpoint),
		continuePrompt: prependCheckpointSummary(continuation, checkpoint),
	};
}

export function findThreadCheckpoint(runsRoot: string, currentRunDir: string, threadId: string | undefined): RunCheckpoint | undefined {
	const current = readCheckpoint(currentRunDir);
	if (current || !threadId) return current;
	try {
		// 一次枚举就把 isDirectory 与 mtime 读出来：排序器里再 statSync 会有两个问题——
		// 候选目录在排序期间消失会抛出，导致**整个**查找失败（其它有效候选也一起丢掉），而且 O(n log n) 次系统调用。
		const runDirectories = readdirSync(runsRoot)
			.map((directory) => {
				const path = join(runsRoot, directory);
				try {
					const stat = statSync(path);
					return stat.isDirectory() ? { path, mtimeMs: stat.mtimeMs } : undefined;
				} catch {
					return undefined;
				}
			})
			.filter((entry): entry is { path: string; mtimeMs: number } => entry !== undefined)
			.sort((left, right) => right.mtimeMs - left.mtimeMs)
			.map((entry) => entry.path);
		for (const directory of runDirectories) {
			try {
				const metadata = JSON.parse(readFileSync(join(directory, "meta.json"), "utf8"));
				if (metadata.threadId === threadId) {
					const checkpoint = readCheckpoint(directory);
					if (checkpoint) return checkpoint;
				}
			} catch {
				/* Skip incomplete and unrelated runs. */
			}
		}
	} catch {
		return undefined;
	}
}
