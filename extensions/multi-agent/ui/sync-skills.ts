/**
 * `/agent sync-skills`：把主家（用户真实 home）的 skills / external-commands 补链到各隔离 profile。
 *
 * 为什么需要：多账户 profile 各自有 configDir（codex=CODEX_HOME / qoder=QODERCN_CONFIG_DIR），
 * 而共享是**建 profile 时一次性软链**的——之后新装的 skill 不会自动出现在已有 profile 里，
 * 于是"我装了新技能，但派给 qoder-agent 的任务用不到"。这是能力缺口，不是策略问题。
 *
 * 边界（按项目五条原则）：
 *  - **单一源**：真身永远在用户 home，profile 里只有符号链接；本模块从不复制内容。
 *  - **原子**：逐个条目创建链接（缺才建），失败不影响其它条目；不删任何东西。
 *  - **可回溯**：返回逐条动作清单，命令把它打印出来（谁被链上、谁已存在）。
 *  - **默认安全**：默认 dry-run，`--apply` 才落盘。
 *  - **只共享工具类资产**：skills 与 external-commands。**不碰** auth / memories / settings，
 *    那些是账户身份与上下文，混用会把 A 账户的记忆带给 B 账户。
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CheckedAgentsConfig } from "../core/agents-config.js";

/** 只共享这两类：工具/技能。账户身份与记忆不在此列（见模块头）。 */
const SHARED_DIRS = ["skills", "external-commands"] as const;

export interface SyncAction {
	readonly profile: string;
	readonly dir: string;
	readonly name: string;
	readonly status: "linked" | "exists" | "skipped";
	readonly reason?: string;
}

export interface SyncResult {
	readonly actions: readonly SyncAction[];
	readonly applied: boolean;
}

/**
 * 主家位置：qoder 用 `~/.qoder-cn`，codex 用 `$CODEX_HOME` 或 `~/.codex`。
 * HOME 先读传入的 env（可用性也是可测性：`homedir()` 在进程启动时就定了，测试没法换家）。
 */
function homeOf(agent: "qoder" | "codex", env: NodeJS.ProcessEnv = process.env): string {
	const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
	if (agent === "qoder") return join(home, ".qoder-cn");
	return env.CODEX_HOME?.trim() || join(home, ".codex");
}

function entries(dir: string): string[] {
	try {
		return readdirSync(dir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
			.map((entry) => entry.name);
	} catch {
		// 目录不存在 = 这个 agent 没装任何技能：不是错误，返回空即可
		return [];
	}
}

/**
 * 计算并（可选）执行补链。
 *
 * 判据只有一条：**profile 的目标目录里没有同名条目就建链接**。已有条目一律不动——
 * 包括用户手动改过的链接与真实目录（宁可少补，不可覆盖别人的东西）。
 */
export function syncProfileSkills(config: CheckedAgentsConfig, options: { apply?: boolean; env?: NodeJS.ProcessEnv } = {}): SyncResult {
	const env = options.env ?? process.env;
	const actions: SyncAction[] = [];
	for (const [profileName, profile] of Object.entries(config.profiles ?? {})) {
		const configDir = profile.configDir?.trim();
		if (!configDir) continue; // 没有隔离目录的 profile 本来就用主家，无需补链
		const agent = profile.agent === "codex" ? "codex" : "qoder";
		const sourceRoot = homeOf(agent, env);
		const targetRoot = configDir.startsWith("~") ? configDir.replace(/^~/, env.HOME?.trim() || homedir()) : configDir;
		for (const dir of SHARED_DIRS) {
			for (const name of entries(join(sourceRoot, dir))) {
				const source = join(sourceRoot, dir, name);
				const target = join(targetRoot, dir, name);
				if (lstatSync(target, { throwIfNoEntry: false })) {
					actions.push({ profile: profileName, dir, name, status: "exists" });
					continue;
				}
				if (!options.apply) {
					actions.push({ profile: profileName, dir, name, status: "linked", reason: "dry-run" });
					continue;
				}
				try {
					mkdirSync(join(targetRoot, dir), { recursive: true });
					symlinkSync(source, target, "dir");
					actions.push({ profile: profileName, dir, name, status: "linked" });
				} catch (error) {
					actions.push({
						profile: profileName,
						dir,
						name,
						status: "skipped",
						reason: error instanceof Error ? error.message : String(error),
					});
				}
			}
		}
	}
	return { actions, applied: options.apply === true };
}

/** 一行式摘要：补了几条、已存在几条、跳过几条（命令与回执共用同一段文本）。 */
export function describeSync(result: SyncResult): string {
	const count = (status: SyncAction["status"]) => result.actions.filter((item) => item.status === status).length;
	const head = result.applied ? "已补链" : "待补链（dry-run）";
	const skipped = result.actions.filter((item) => item.status === "skipped");
	const detail = skipped.slice(0, 3).map((item) => `${item.profile}/${item.name}: ${item.reason ?? "失败"}`);
	return [`${head} ${count("linked")} 条，已存在 ${count("exists")} 条，跳过 ${count("skipped")} 条`, ...detail].join("\n");
}

/** 供测试与命令复用：目标目录里是否已有同名条目（不跟随符号链接）。 */
export function hasEntry(path: string): boolean {
	return Boolean(lstatSync(path, { throwIfNoEntry: false }));
}

export { existsSync };
