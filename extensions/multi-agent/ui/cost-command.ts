/**
 * Registers the Pi command for the disk-backed delivery cost view.
 * Registration follows the session feature gate so disabled metrics expose no command.
 * Text and JSON use the same snapshot so both views report the same retained runs.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatCostMetrics, type CostMetrics } from "../store/metrics.js";

export function registerCostCommand(pi: ExtensionAPI, metrics?: CostMetrics) {
	if (!metrics) return;
	pi.registerCommand("codex-cost", {
		description: "磁盘重建交付成本：/codex-cost [--json] [--limit N]（默认最近 10 次 merged）",
		handler: async (args, ctx) => {
			const parts = (args ?? "").trim().split(/\s+/).filter(Boolean);
			let json = false,
				limit = 10;
			for (let i = 0; i < parts.length; i++) {
				if (parts[i] === "--json") json = true;
				else if (parts[i] === "--limit" && /^\d+$/.test(parts[i + 1] ?? "")) limit = Number(parts[++i]);
				else return ctx.ui.notify("用法：/codex-cost [--json] [--limit N]（N=1..100）", "warning");
			}
			// Bound the merged history displayed by either view while retaining the existing CLI range.
			if (limit < 1 || limit > 100) return ctx.ui.notify("用法：/codex-cost [--json] [--limit N]（N=1..100）", "warning");
			const snapshot = metrics.snapshot(limit);
			ctx.ui.notify(json ? JSON.stringify(snapshot, null, 2) : formatCostMetrics(snapshot), "info");
		},
	});
}
