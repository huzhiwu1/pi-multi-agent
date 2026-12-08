import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createExtensionState } from "./multi-agent/core/state.js";
import { registerTools } from "./multi-agent/ui/tools.js";
import { registerCommands } from "./multi-agent/ui/commands.js";
import { registerEvents } from "./multi-agent/ui/events.js";
import { registerPrompts } from "./multi-agent/ui/prompts.js";

/** Pi entry: one state container, registration in dependency order. */
export default function (pi: ExtensionAPI) {
	const state = createExtensionState();
	registerTools(pi, state);
	registerCommands(pi, state);
	registerEvents(pi, state);
	registerPrompts(pi, state);
}
