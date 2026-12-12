/**
 * 挂载命令只剩「存量清理」：注入退役（mount=none）后，Pi 启动不再改任何对方 CLI 的配置，
 * 本命令负责把历史注入产物按 marker 收走（--prune 收悬空 / --unmount 全收）。
 * 参数处理留在 ui 层；所有权判定、冲突检测与备份格式归 core/mount.ts。
 * dry-run 与 apply 展示同一份计划；apply 前强制备份（清理不可逆）。
 */
import type { CommandRegistrar } from "./command-router.js";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pickProfile } from "../core/agents-config.js";
import { AGENT_DIR } from "../core/config.js";
import {
	applyMcpBlocks,
	applySkillMounts,
	backupMountChanges,
	planMcpBlocks,
	planSkillMounts,
	qoderMountPath,
	type MountAction,
	type MountMode,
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
	// 清理针对的是历史注入产物，它们只可能落在 profile 的独立 configDir，绝不动默认登录根。
	if (agent === "codex" && (!configured || [codexHome, join(home, ".codex"), home].includes(configured))) {
		throw new Error("Codex 挂载清理需要 profile 的独立 configDir");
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
	const supported = ["--apply", "--dry-run", "--prune", "--unmount"];
	if (
		!profile ||
		profile.startsWith("--") ||
		tokens.some((token) => !supported.includes(token)) ||
		(flags.has("--prune") && flags.has("--unmount")) ||
		(flags.has("--apply") && flags.has("--dry-run"))
	) {
		throw new Error("用法：/agent mount [--profile <名称>] [--dry-run|--apply] [--prune|--unmount]");
	}
	const mode: MountMode = flags.has("--unmount") ? "unmount" : "prune";
	return { profile, mode, apply: flags.has("--apply") } as const;
}

export function registerMountCommand(router: CommandRegistrar, targetFor = resolveMountTarget): void {
	router.addCommand("mount", {
		description: "清理历史注入的 Pi skills/MCP 挂载（--dry-run 预览，--apply 先备份再删）",
		handler: async (raw, ctx) => {
			try {
				const options = parseMountArgs(raw ?? "");
				const target = targetFor(options.profile);
				const mcp = planMcpBlocks(target);
				const skills = planSkillMounts(target, options.mode);
				const actions = [...skills, ...mcp];
				// apply 前先备份：manifest 存 before 字节与软链身份，是清理唯一的回滚依据。
				const backup = options.apply ? backupMountChanges(target, actions) : undefined;
				if (options.apply) {
					applyMcpBlocks(mcp);
					applySkillMounts(skills);
				}
				const plan = formatMountPlan(actions, options.apply);
				ctx.ui.notify(
					backup ? `${plan}\n备份：${backup}` : plan,
					actions.some((entry) => entry.action === "conflict") ? "warning" : "info",
				);
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});
}
