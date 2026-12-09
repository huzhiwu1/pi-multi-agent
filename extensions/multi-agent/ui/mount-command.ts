/**
 * Mounting remains an explicit command so starting Pi never changes another CLI.
 * Argument handling stays here while the core owns filesystem ownership checks.
 * The same formatted plan is shown with or without permission to apply it.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pickProfile } from "../core/agents-config.js";
import { AGENT_DIR } from "../core/config.js";
import {
	applyMcpBlocks,
	applySkillMounts,
	planMcpBlocks,
	planSkillMounts,
	qoderMountPath,
	type MountAction,
	type MountTarget,
} from "../core/mount.js";

const labels = { add: "新增", update: "更新", conflict: "冲突", delete: "删除" };

export function formatMountPlan(actions: readonly MountAction[], apply: boolean): string {
	const rows = Object.entries(labels).flatMap(([action, label]) =>
		actions.filter((entry) => entry.action === action).map((entry) => `${label} ${entry.path}（${entry.reason}）`),
	);
	return [apply ? "挂载执行结果" : "挂载计划（dry-run）", ...(rows.length ? rows : ["没有变更"])].join("\n");
}

function resolveMountTarget(profileName: string): MountTarget {
	const selected = pickProfile(profileName);
	if (selected.error) throw new Error(selected.error);
	const home = homedir();
	const { agent, configDir } = selected.profile;
	const configured = configDir && resolve(home, configDir.replace(/^~(?=\/|$)/, home));
	const codexHome = resolve(process.env.CODEX_HOME || join(home, ".codex"));
	// Codex plugin activation belongs to a configured profile, never the default login root.
	if (agent === "codex" && (!configured || [codexHome, join(home, ".codex"), home].includes(configured))) {
		throw new Error("Codex 挂载需要 profile 的独立 configDir");
	}
	return {
		agent,
		configDir:
			configured || resolve(selected.profile.env?.QODERCN_CONFIG_DIR || process.env.QODERCN_CONFIG_DIR || join(home, ".qoder-cn")),
		qoderMcpPath: qoderMountPath(AGENT_DIR, selected.name),
	};
}

function parseMountArgs(raw: string) {
	const tokens = raw.trim().split(/\s+/).filter(Boolean);
	const index = tokens.indexOf("--profile");
	const profile = index < 0 ? "codex" : tokens.splice(index, 2)[1];
	const flags = new Set(tokens);
	const supported = ["--apply", "--dry-run", "--check", "--prune", "--unmount", "--include-unreviewed"];
	if (
		!profile ||
		profile.startsWith("--") ||
		tokens.some((token) => !supported.includes(token)) ||
		(flags.has("--prune") && flags.has("--unmount")) ||
		(flags.has("--apply") && (flags.has("--dry-run") || flags.has("--check")))
	) {
		throw new Error("用法：/agent-mount [--profile <名称>] [--dry-run|--check|--apply] [--prune|--unmount] [--include-unreviewed]");
	}
	const mode = flags.has("--unmount") ? "unmount" : flags.has("--prune") ? "prune" : "sync";
	return { profile, mode, apply: flags.has("--apply"), includeUnreviewed: flags.has("--include-unreviewed") } as const;
}

export function registerMountCommand(pi: ExtensionAPI, targetFor = resolveMountTarget, agentDir = AGENT_DIR): void {
	pi.registerCommand("agent-mount", {
		description: "预览 Pi skills/MCP 挂载，使用 --apply 写入",
		handler: async (raw, ctx) => {
			try {
				const options = parseMountArgs(raw ?? "");
				const target = targetFor(options.profile);
				// Plan and validate MCP first so a rejected secret cannot leave a partial skill mount.
				const mcp = planMcpBlocks(agentDir, target, options.mode, options.includeUnreviewed);
				const skills = planSkillMounts(agentDir, target, options.mode);
				if (options.apply) {
					applyMcpBlocks(mcp);
					applySkillMounts(skills);
				}
				const actions = [...skills, ...mcp];
				ctx.ui.notify(
					formatMountPlan(actions, options.apply),
					actions.some((entry) => entry.action === "conflict") ? "warning" : "info",
				);
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});
}
