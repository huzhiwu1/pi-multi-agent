/**
 * 原生清单枚举：外部 agent 自己已经看得见哪些 skills / MCP server。
 *
 * 为什么需要：`brief` 里我们会列一份"你可以用这些技能"，但如果 agent 的原生配置里本来就有同一批，
 * 等于同一件事说两遍——既费 token，也可能给出冲突指令（同一技能两份描述）。
 * 只有"**真的枚举到了**"才能去重；枚举不到就必须全量注入并标记 unknown，
 * 否则会出现"我们以为它有、其实它看不到"→ brief 里把唯一可用的索引删掉。
 *
 * 边界：只读配置文件（不启动、不探测 CLI），失败一律返回 enumerated=false。
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface NativeInventory {
	/** 原生可见的技能名（目录名即技能名） */
	skills: string[];
	/** 原生可见的 MCP server 名 */
	mcp: string[];
	/** true 只在"确实读到并解析成功"时为 true；false 时调用方不得去重 */
	enumerated: boolean;
}

function listSkillDirs(root: string): string[] {
	try {
		if (!existsSync(root) || !statSync(root).isDirectory()) return [];
		return readdirSync(root).filter((name) => {
			try {
				return statSync(join(root, name)).isDirectory();
			} catch {
				return false;
			}
		});
	} catch {
		return [];
	}
}

/** 从 TOML 里抠出 `[mcp_servers.<name>]` 的 name；不引第三方解析器。 */
function mcpNamesFromToml(text: string): string[] {
	const names = new Set<string>();
	for (const line of text.split(/\r?\n/)) {
		const hit = line.match(/^\s*\[mcp_servers\.([A-Za-z0-9_.-]+)\]/);
		if (hit?.[1]) names.add(hit[1]);
	}
	return [...names];
}

function mcpNamesFromJson(text: string): string[] {
	try {
		const parsed = JSON.parse(text) as { mcpServers?: Record<string, unknown>; mcp?: { servers?: Record<string, unknown> } };
		return Object.keys(parsed.mcpServers ?? parsed.mcp?.servers ?? {});
	} catch {
		return [];
	}
}

/**
 * codex：`$CODEX_HOME/config.toml` 的 mcp_servers + `$CODEX_HOME/skills/*`。
 * qoder：`<configDir>/settings.json` 的 mcpServers + `<configDir>/skills/*`。
 */
export function readNativeInventory(
	agent: "codex" | "qoder",
	options: { configDir?: string; env?: NodeJS.ProcessEnv } = {},
): NativeInventory {
	const env = options.env ?? process.env;
	const root = options.configDir ?? (agent === "codex" ? (env.CODEX_HOME ?? join(homedir(), ".codex")) : join(homedir(), ".qoder-cn"));
	const skills = listSkillDirs(join(root, "skills"));
	let mcp: string[] = [];
	let configRead = false;
	if (agent === "codex") {
		const path = join(root, "config.toml");
		try {
			mcp = mcpNamesFromToml(readFileSync(path, "utf8"));
			configRead = true;
		} catch {
			/* 没配置文件：不算枚举成功 */
		}
	} else {
		for (const name of ["settings.json", "config.json"]) {
			const path = join(root, name);
			try {
				const parsed = mcpNamesFromJson(readFileSync(path, "utf8"));
				if (parsed.length) mcp = parsed;
				configRead = true;
				break;
			} catch {
				/* 试下一个 */
			}
		}
	}
	// 只有"配置读到了"或"技能目录里真有东西"才算枚举成功；两者都空 → 交给调用方标记 unknown
	return { skills, mcp, enumerated: configRead || skills.length > 0 };
}

/**
 * 去重：从"我们准备注入的技能名"里去掉 agent 原生已经有的。
 * 名字比较用最后一段（`lark-doc` 与 `skills/lark-doc` 视为同一个）。
 */
export function dedupeSkills(injected: string[], native: NativeInventory): { kept: string[]; dropped: string[] } {
	if (!native.enumerated || !native.skills.length) return { kept: injected, dropped: [] };
	const owned = new Set(native.skills.map((name) => name.toLowerCase()));
	const kept: string[] = [];
	const dropped: string[] = [];
	for (const skill of injected) {
		const last = skill.split("/").pop()?.toLowerCase() ?? skill.toLowerCase();
		if (owned.has(last)) dropped.push(skill);
		else kept.push(skill);
	}
	return { kept, dropped };
}
