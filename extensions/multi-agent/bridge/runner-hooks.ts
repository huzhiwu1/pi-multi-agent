/**
 * The child-process driver needs lifecycle callbacks for policy and storage.
 * Settlement receives the state accumulated by the event pump so snapshots
 * retain the same event, status and progress ordering across both agents.
 */
import type { WriteStream } from "node:fs";
import type { Board, RunResult, SpawnArgs } from "../core/types.js";
import type { Questions } from "../ui/questions.js";
import type { RunHeartbeat } from "../store/heartbeat.js";
import type { AgentExit } from "./agent-spawn.js";
import type { BridgeEvents } from "./bridge-events.js";
import type { EventLogContext } from "./event-log.js";

export interface RunnerLifecycle extends EventLogContext {
	a: SpawnArgs;
	board: Board;
	bridgeEvents?: BridgeEvents;
	questions?: Questions;
	result: RunResult;
	started: number;
	attempt?: ReturnType<BridgeEvents["start"]>;
	upstreamErrors: unknown[];
	progressStream?: WriteStream;
	toolCount: number;
	stalled: boolean;
	capped: boolean;
	turnDone: boolean;
	phase: "spawn" | "thinking" | "tool" | "finalizing" | "ended";
}

export interface RunnerHooks {
	open(context: RunnerLifecycle): boolean;
	beat(runDir: string, phase: RunnerLifecycle["phase"], detail: string): void;
	refreshHeartbeat(runDir: string, phase: RunnerLifecycle["phase"], line: string): RunnerLifecycle["phase"];
	readHeartbeat(runDir: string): RunHeartbeat | undefined;
	recordCommand(runDir: string, phase: RunnerLifecycle["phase"], command: string): void;
	recordTool(runDir: string, toolCount: number): void;
	recordPid(runDir: string, pid: number | undefined): void;
	// Final logging sits between question handling and settlement. The callback
	// keeps that order while the driver retains ownership of progress delivery.
	finish(context: RunnerLifecycle, exit: AgentExit, log: (text: string) => void, stopWatching: () => void): RunResult;
}
