import { createQuestions } from "../ui/questions.js";
import type { Board, ExtensionState } from "./types.js";
import { createBoard, subscribeBoard } from "../ui/board.js";
import { createScheduler } from "../run/scheduler.js";
import { createBridgeEvents } from "../bridge/bridge-events.js";
import { createCostLedger } from "../store/cost.js";
import { MAX_PARALLEL } from "./config.js";
import { createSharedLeases, type SharedLeases } from "../run/leases.js";
import { createRunRecovery } from "../store/runs.js";
import { createMemory } from "../store/memory.js";
import { createCostMetrics } from "../store/metrics.js";

export function createExtensionState(leaseService?: SharedLeases): ExtensionState {
	const leases = process.env.PI_CODEX_SHARED_LEASES === "1" ? (leaseService ?? createSharedLeases()) : undefined;
	const state: ExtensionState = {
		...(process.env.PI_CODEX_COST === "1" ? { metrics: createCostMetrics() } : {}),
		...(process.env.PI_CODEX_MEMORY_V2 === "1" ? { memory: createMemory() } : {}),
		...(leases ? { leases, runRecovery: createRunRecovery(undefined, undefined, leases, process.cwd()) } : {}),
		delegations: 0,
		questions: process.env.PI_CODEX_QUESTIONS === "1" ? createQuestions() : undefined,
		costs: createCostLedger(),
		scheduler: process.env.PI_CODEX_SCHEDULER === "1" || leases ? createScheduler({ maxParallel: MAX_PARALLEL, leases }) : undefined,
		lastCtx: undefined,
		uiCtx: undefined,
		jobs: new Map(),
		boardRows: new Map(),
		boardTimer: undefined,
		board: undefined as unknown as Board,
		reset() {
			state.delegations = 0;
		},
	};
	state.runRecovery?.refresh(state.jobs);
	state.board = createBoard(() => state.uiCtx, state, process.env.PI_CODEX_BRIDGE_EVENTS === "1" || !!state.metrics);
	if (process.env.PI_CODEX_BRIDGE_EVENTS === "1" || state.metrics) {
		state.bridgeEvents = createBridgeEvents(state.costs, () => state.scheduler?.stop());
		subscribeBoard(state.board, state.bridgeEvents);
	}
	return state;
}
