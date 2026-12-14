/**
 * 角色（roles/*.md）加载与解析。
 *
 * 为什么需要 loader 而不是把角色写死成常量：角色是"可改的策略"，不是代码——
 * 用户要能在 ~/.pi/agent/roles/ 里加一个 reviewer 角色，不改仓库、不重新发布。
 *
 * 解析规则很窄（frontmatter + 正文），刻意不引入 YAML 库：角色文件是我们自己写的，
 * 多一个依赖换来的是更宽的语法、更多"为什么这个字段没生效"的困惑。
 */
import { readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_DIR } from "../core/config.js";
import { resolveRoleForTask } from "./role.js";
import type { RoleDefinition } from "./types.js";

export type LoadedRole = RoleDefinition & { profile?: string; body: string; source: string };

const bundledRoles = fileURLToPath(new URL("../roles/", import.meta.url));

/** `.pi/agents/` 是上游 pi-subagents 的目录约定；只有它允许省略 sandbox。 */
/**
 * `tools: read, grep, find` 这种 CSV 写法要拆开——上游 README 就是这种格式，
 * 而我们的 frontmatter 解析器只会把整行当一个值（`[a,b]` 形式才拆）。
 * 反直觉处：只在值里含逗号且**没有被引号包住**时才拆，避免把 `--flag=a,b` 这类工具参数拆坏。
 */
function expandCsv(values: string[] | undefined): string[] | undefined {
	if (!values) return undefined;
	const out = values.flatMap((value) =>
		value.includes(",") && !/^(['"]).*\1$/u.test(value) ? value.split(",").map((part) => part.trim()) : [value],
	);
	return out.filter(Boolean);
}

function isUpstreamAgentFile(source: string): boolean {
	return source.includes(`${join(".pi", "agents")}`);
}

function scalar(value: string): string {
	const trimmed = value.trim();
	return /^(['"]).*\1$/.test(trimmed) ? trimmed.slice(1, -1) : trimmed;
}

/** Read the scalar and string-list fields used by the role frontmatter. */
// 逐行解析 frontmatter：只认 `key: value`，未知键直接报错（静默忽略会让人以为自己配上了）。
export function parseRoleFile(content: string, source: string): LoadedRole {
	const match = content
		.replace(/^\uFEFF/, "")
		.replace(/\r\n?/g, "\n")
		.match(/^---[ \t]*\n([\s\S]*?)^---[ \t]*(?:\n|$)/m);
	if (!match || match.index !== 0) throw new Error(`${source}: missing role frontmatter`);
	const fields = new Map<string, string[]>();
	let currentField: string | undefined;
	for (const line of match[1].split("\n")) {
		if (!line.trim() || line.trimStart().startsWith("#")) continue;
		const entry = line.match(/^([\w]+):[ \t]*(.*)$/);
		const item = line.match(/^[ \t]+-[ \t]+(.+)$/);
		if (entry && !fields.has(entry[1])) {
			currentField = entry[1];
			const value = entry[2].trim();
			fields.set(
				currentField,
				value.startsWith("[") && value.endsWith("]")
					? value.slice(1, -1).trim()
						? value.slice(1, -1).split(",").map(scalar)
						: []
					: value
						? [scalar(value)]
						: [],
			);
		} else if (item && currentField) {
			fields.get(currentField)!.push(scalar(item[1]));
		} else {
			throw new Error(`${source}: invalid role frontmatter line: ${line}`);
		}
	}
	// 上游 `.pi/agents/*.md` 通常**不写 name**，用文件名当名字（实测 `minimal.md` 只有 description）。
	// 只在兼容目录这么做；我们自己的 roles/ 仍然要求显式 name，避免"文件名即契约"。
	const name = fields.get("name")?.[0] ?? (isUpstreamAgentFile(source) ? basename(source).replace(/\.md$/u, "") : undefined);
	const description = fields.get("description")?.[0];
	const defaultSandbox = (fields.get("sandbox") ?? fields.get("defaultSandbox"))?.[0];
	const stance = fields.get("stance")?.[0] ?? "worker";
	const version = Number(fields.get("version")?.[0] ?? 1);
	// 兼容上游 `@tintinweb/pi-subagents` 的 `.pi/agents/*.md`：它没有 sandbox 字段，
	// 我们有。缺省按 workspace（能改文件但不额外开 worktree），比"直接拒绝"更符合"同一份角色两边都能用"。
	const sandboxValue = defaultSandbox ?? (isUpstreamAgentFile(source) ? "workspace" : undefined);
	if (!name || !description || (sandboxValue !== "read" && sandboxValue !== "workspace" && sandboxValue !== "full")) {
		throw new Error(`${source}: role requires name, description and sandbox (read, workspace or full)`);
	}
	if (stance !== "worker" && stance !== "reviewer" && stance !== "adversarial" && stance !== "recon") {
		throw new Error(`${source}: invalid role stance ${stance}`);
	}
	if (!Number.isSafeInteger(version) || version < 1) throw new Error(`${source}: invalid role version`);
	if (fields.has("sandbox") && fields.has("defaultSandbox") && fields.get("defaultSandbox")?.[0] !== defaultSandbox) {
		throw new Error(`${source}: conflicting sandbox and defaultSandbox`);
	}
	return {
		name,
		description,
		defaultSandbox: sandboxValue,
		stance,
		version,
		source,
		profile: fields.get("profile")?.[0],
		defaultModel: fields.get("model")?.[0] ?? fields.get("defaultModel")?.[0],
		defaultEffort: fields.get("thinking")?.[0] ?? fields.get("effort")?.[0] ?? fields.get("defaultEffort")?.[0],
		allowedSkills: fields.get("skills") ?? fields.get("allowedSkills") ?? [],
		allowedTools: expandCsv(fields.get("tools") ?? fields.get("allowedTools")),
		responsibilities: fields.get("responsibilities") ?? [],
		forbiddenActions: fields.get("forbiddenActions") ?? [],
		body: match.input!.slice(match[0].length).trim(),
	};
}

export function loadRoles(cwd: string, agentDir = AGENT_DIR): LoadedRole[] {
	const roles: LoadedRole[] = [];
	// 顺序即优先级：项目 roles/ > 内置 > 用户 roles/ > 上游格式 .pi/agents/（最低，兼容用）
	for (const directory of new Set([join(cwd, "roles"), bundledRoles, join(agentDir, "roles"), join(cwd, ".pi", "agents")])) {
		let entries;
		try {
			entries = readdirSync(directory, { withFileTypes: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
		for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
			if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
			const source = join(directory, entry.name);
			roles.push(parseRoleFile(readFileSync(source, "utf8"), source));
		}
	}
	return roles;
}

export function resolveDelegationRole(cwd: string, name: string, sandbox: RoleDefinition["defaultSandbox"]): LoadedRole {
	return resolveRoleForTask(loadRoles(cwd), { role: name, defaultRole: name, profileSandbox: sandbox }).role;
}
