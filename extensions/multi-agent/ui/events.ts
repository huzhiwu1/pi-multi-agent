import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ExtensionState } from "../core/types.js";
import { pruneWorktrees } from "../bridge/git.js";
import { pruneRuns } from "../store/runs.js";
import { registerAgentStatus } from "./agent-status.js";

export function registerEvents(pi: ExtensionAPI, state: ExtensionState) {
	registerAgentStatus(pi, state);
	pi.on("session_start", async (_e, ctx) => {
		state.lastCtx = ctx;
		state.uiCtx = ctx;
		state.appServerPool?.closeAll();
		state.reset();
		// Retention needs Git cleanup before the run directory is discarded.
		pruneRuns(pruneWorktrees);
	});
	pi.on("session_shutdown", async () => {
		state.appServerPool?.closeAll();
	});
	pi.on("session_before_switch", async () => {
		state.reset();
	});
}
