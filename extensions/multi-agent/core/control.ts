/**
 * Record the control exercised by the launch rather than the CLI capability matrix.
 * The orchestrator supplies the configuration root actually passed to the child.
 * Inventory is independent of control because a config root may contain user state.
 */
import type { AgentName, RunAudit } from "./types.js";

export function resolveControlLevel(options: {
	agent: AgentName;
	configDir?: string;
	mountedMarketplace?: boolean;
}): NonNullable<RunAudit["controlLevel"]> {
	// The launch does not replace the system prompt, even when the CLI supports replacement.
	return options.configDir || (options.agent === "codex" && options.mountedMarketplace) ? "L2" : "L1";
}
