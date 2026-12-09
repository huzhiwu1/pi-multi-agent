/**
 * Pi owns the source files, while each CLI owns its configuration root.
 * Mount plans carry ownership and observed state so dry-run and apply agree.
 * Only validated MCP definitions cross into generated files or transport options.
 */
import { createHash, randomUUID } from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	renameSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

type MountMode = "sync" | "prune" | "unmount";
export interface MountTarget {
	agent: "codex" | "qoder";
	configDir: string;
	qoderMcpPath: string;
}
type FileState = { kind: "missing" | "other" } | { kind: "file"; content: string } | { kind: "link"; target: string; identity: string };
type Change =
	| { kind: "file"; before: FileState; after?: string }
	| { kind: "skill"; marker: string; before: FileState; markerBefore: FileState; source?: string };
export interface MountAction {
	action: "add" | "update" | "conflict" | "delete";
	path: string;
	reason: string;
	change?: Change;
}
interface StdioServer {
	command: string;
	args?: string[];
	env?: Record<string, string>;
}
export type MountedMcpServers = Record<string, StdioServer>;
const begin = "# >>> pi-multi-agent managed (generated, do not edit) >>>";
const end = "# <<< pi-multi-agent managed <<<";
const safeName = /^[A-Za-z0-9_-]+$/;
const envReference = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

function missing<T>(read: () => T): T | undefined {
	try {
		return read();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return undefined;
	}
}

// A directory symlink could redirect both ownership checks and writes to another profile.
function plainParents(path: string): boolean {
	const parents: string[] = [];
	for (let parent = dirname(path); parent !== dirname(parent); parent = dirname(parent)) parents.unshift(parent);
	for (const parent of parents) {
		const metadata = missing(() => lstatSync(parent));
		// macOS exposes its temporary roots through these system aliases.
		if (metadata?.isSymbolicLink() && ["/tmp", "/var"].includes(parent) && resolve("/", readlinkSync(parent)) === `/private${parent}`)
			continue;
		if (metadata && !metadata.isDirectory()) return false;
	}
	return true;
}

function readState(path: string): FileState {
	if (!plainParents(path)) return { kind: "other" };
	const metadata = missing(() => lstatSync(path, { bigint: true }));
	if (!metadata) return { kind: "missing" };
	if (metadata.isSymbolicLink()) {
		return {
			kind: "link",
			target: readlinkSync(path),
			identity: `${metadata.dev}:${metadata.ino}:${metadata.birthtimeNs}`,
		};
	}
	if (metadata.isFile()) return { kind: "file", content: readFileSync(path, "utf8") };
	return { kind: "other" };
}

function conflict(path: string, reason: string): MountAction {
	return { action: "conflict", path, reason };
}

function skillNames(path: string): string[] {
	if (!plainParents(join(path, "entry"))) return [];
	return (missing(() => readdirSync(path)) ?? []).filter((name) => safeName.test(name)).sort();
}

function planSkill(path: string, marker: string, source: string, wanted: boolean, prune: boolean): MountAction[] {
	const before = readState(path);
	const markerBefore = readState(marker);
	// Link identity distinguishes a user-replaced link even if it points at the same Pi skill.
	const owned =
		before.kind === "link" &&
		before.target === source &&
		markerBefore.kind === "file" &&
		markerBefore.content === json({ target: source, identity: before.identity });
	if (wanted && owned) return [];
	if (!wanted && !prune) return [];
	if (before.kind === "missing" && markerBefore.kind === "missing" && !wanted) return [];
	if (!owned && (before.kind !== "missing" || markerBefore.kind !== "missing")) {
		return [conflict(path, "软链或标记属于现有配置")];
	}
	return [
		{
			action: wanted ? "add" : "delete",
			path,
			reason: wanted ? "连接 Pi skill 真源" : "移除已标记的 skill",
			change: { kind: "skill", marker, before, markerBefore, source: wanted ? source : undefined },
		},
	];
}

export function planSkillMounts(agentDir: string, target: MountTarget, mode: MountMode = "sync"): MountAction[] {
	const sourceDir = resolve(agentDir, "skills");
	const skillDir = target.agent === "codex" ? join(target.configDir, "plugins/pi-bundle/skills") : join(target.configDir, "skills");
	const markerDir = join(target.configDir, ".pi-multi-agent/skill-links");
	const sources =
		mode === "unmount"
			? []
			: skillNames(sourceDir).filter((name) => missing(() => statSync(join(sourceDir, name, "SKILL.md")))?.isFile());
	const names = new Set([...sources, ...(mode === "sync" ? [] : skillNames(markerDir))]);
	return [...names]
		.map((name) =>
			planSkill(join(skillDir, name), join(markerDir, name), join(sourceDir, name), sources.includes(name), mode !== "sync"),
		)
		.flat();
}

function object(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseConfig(text: string, path: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		// Native JSON diagnostics can echo literal credentials from a malformed source file.
		throw new Error(`MCP 或 marketplace JSON 无效（${path}）`);
	}
}

function readStdioServer(value: unknown): StdioServer {
	if (
		!object(value) ||
		(value.type !== undefined && value.type !== "stdio") ||
		Object.keys(value).some((key) => !["type", "command", "args", "env", "trust"].includes(key)) ||
		typeof value.command !== "string" ||
		!/^[A-Za-z0-9_./@+-]+$/.test(value.command)
	) {
		throw new Error("仅支持已审核的 stdio MCP server，且 command 必须是可执行文件名或路径");
	}
	const { args, env, command } = value;
	if (
		args !== undefined &&
		(!Array.isArray(args) ||
			args.some(
				(arg) =>
					typeof arg !== "string" ||
					/(?:token|secret|password|api[-_]?key|authorization|credential|bearer)/i.test(arg) ||
					/[\r\n;&|$`]/.test(arg) ||
					/:\/\/[^/\s]*@|[?&][^=]+=/u.test(arg),
			))
	) {
		throw new Error("MCP 参数含潜在秘密或内联命令，请通过 env 使用 ${ENV} 引用");
	}
	if (
		env !== undefined &&
		(!object(env) ||
			Object.entries(env).some(
				([name, reference]) =>
					!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof reference !== "string" || !envReference.test(reference),
			))
	) {
		throw new Error("MCP env 必须为 ${ENV} 引用，拒绝明文值");
	}
	return {
		command,
		...(args === undefined ? {} : { args: args as string[] }),
		...(env === undefined ? {} : { env: env as Record<string, string> }),
	};
}

function readServers(value: unknown, includeUnreviewed: boolean): MountedMcpServers {
	if (!object(value) || !object(value.mcpServers)) throw new Error("MCP 配置必须包含 mcpServers 对象");
	return Object.fromEntries(
		Object.entries(value.mcpServers)
			.sort(([left], [right]) => left.localeCompare(right))
			.filter(([, server]) => includeUnreviewed || !object(server) || server.trust !== "unreviewed")
			.map(([name, server]) => {
				if (!safeName.test(name)) throw new Error("MCP server 名称只允许字母、数字、下划线和连字符");
				return [name, readStdioServer(server)];
			}),
	);
}

function fileChange(path: string, before: FileState, after: string | undefined, reason: string): MountAction[] {
	if ((before.kind === "file" && before.content === after) || (before.kind === "missing" && after === undefined)) return [];
	return [
		{
			action: after === undefined ? "delete" : before.kind === "missing" ? "add" : "update",
			path,
			reason,
			change: { kind: "file", before, after },
		},
	];
}

function planMarkedJson(path: string, desired: object | undefined, reason: string): MountAction[] {
	const before = readState(path);
	let existing;
	if (before.kind === "file") {
		try {
			existing = JSON.parse(before.content);
		} catch {
			/* Unrecognized files belong to their owner. */
		}
	}
	if (before.kind !== "missing" && (!object(existing) || existing._piManaged !== true)) {
		return [conflict(path, "现有文件缺少 Pi 所有权标记")];
	}
	return fileChange(path, before, desired && json({ _piManaged: true, ...desired }), reason);
}

function outsideBlock(content: string): string | undefined {
	const starts = [...content.matchAll(/^# >>> pi-multi-agent managed \(generated, do not edit\) >>>\r?$/gm)];
	const ends = [...content.matchAll(/^# <<< pi-multi-agent managed <<<\r?$/gm)];
	if (!starts.length && !ends.length) return content;
	const start = starts[0]?.index;
	const finish = ends[0]?.index;
	if (
		starts.length !== 1 ||
		ends.length !== 1 ||
		start === undefined ||
		finish === undefined ||
		finish <= start ||
		(start > 0 && content[start - 1] !== "\n")
	)
		return undefined;
	// The separator belongs to the block so removing it restores the original final byte.
	const after = finish + ends[0][0].length;
	return content.slice(0, Math.max(0, start - 1)) + content.slice(content[after] === "\n" ? after + 1 : after);
}

function codexConflicts(outside: string, servers: MountedMcpServers): boolean {
	// Recognize straightforward tables. Quoted or inline assignments whose ownership cannot
	// be established without a TOML parser are left for the profile owner to resolve.
	const names = Object.keys(servers);
	return outside.split("\n").some((line) => {
		const table = line.match(/^\s*\[\s*mcp_servers\.([\w-]+)(?:\.[\w-]+)*\s*\]\s*(?:#.*)?$/);
		if (table) return names.includes(table[1]);
		return (
			/^\s*(?:\[\[?\s*)?["']?(?:mcp_servers|marketplaces|plugins)\b/.test(line) &&
			(!/^\s*\[/.test(line) || /mcp_servers|pi-local|pi-bundle/.test(line))
		);
	});
}

// Keep variable expansion in the MCP subprocess boundary. Qoder's documented
// configuration only promises literal env values, and Codex env_vars cannot rename keys.
const envAdapter = [
	"const [command, env, ...args] = process.argv.slice(1);",
	"const vars = { ...process.env };",
	"for (const [name, ref] of Object.entries(JSON.parse(env))) {",
	"  const value = process.env[ref.slice(2, -1)];",
	"  if (value === undefined) throw Error('Missing MCP environment reference');",
	"  vars[name] = value;",
	"}",
	"const server = require('node:child_process').spawn(command, args, { env: vars, stdio: 'inherit' });",
	"server.on('error', () => { process.exitCode = 1; });",
	"server.on('exit', (code) => { process.exitCode = code ?? 1; });",
	"for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.kill(signal));",
].join("\n");

function withEnvAdapter(server: StdioServer): StdioServer {
	if (!Object.keys(server.env ?? {}).length) return server;
	return {
		command: process.execPath,
		args: ["-e", envAdapter, "--", server.command, JSON.stringify(server.env), ...(server.args ?? [])],
	};
}

function codexServerToml(name: string, server: StdioServer): string {
	const env = Object.entries(server.env ?? {});
	const alias = env.some(([key, reference]) => reference.slice(2, -1) !== key);
	const { command, args = [] } = alias ? withEnvAdapter(server) : server;
	return [
		`[mcp_servers.${name}]`,
		`command = ${JSON.stringify(command)}`,
		`args = ${JSON.stringify(args)}`,
		`env_vars = ${JSON.stringify(env.map(([, reference]) => reference.slice(2, -1)))}`,
	].join("\n");
}

function planCodexConfig(target: MountTarget, servers: MountedMcpServers, source: string, hash: string, unmount: boolean): MountAction[] {
	const path = join(target.configDir, "config.toml");
	const before = readState(path);
	if (before.kind !== "file" && before.kind !== "missing") return [conflict(path, "配置不是普通文件")];
	const content = before.kind === "file" ? before.content : "";
	const outside = outsideBlock(content);
	if (outside === undefined) return [conflict(path, "托管块标记不完整或重复")];
	if (!unmount && codexConflicts(outside, servers)) return [conflict(path, "存在同名或无法安全识别的 TOML 配置")];
	const block = [
		begin,
		`# source: ${JSON.stringify(source)} @ sha256:${hash}`,
		"[marketplaces.pi-local]",
		'source_type = "local"',
		`source = ${JSON.stringify(target.configDir)}`,
		'[plugins."pi-bundle@pi-local"]',
		"enabled = true",
		...Object.entries(servers).map(([name, server]) => codexServerToml(name, server)),
		end,
	].join("\n");
	const desired = unmount ? outside || (content === outside && before.kind === "file" ? "" : undefined) : `${outside}\n${block}\n`;
	return fileChange(path, before, desired, unmount ? "移除托管 TOML 块" : "同步 marketplace 启用项与 MCP 托管块");
}

export function planMcpBlocks(agentDir: string, target: MountTarget, mode: MountMode = "sync", includeUnreviewed = false): MountAction[] {
	const source = join(agentDir, "mcp.json");
	const raw = mode === "unmount" ? undefined : missing(() => readFileSync(source, "utf8"));
	const servers = raw === undefined ? {} : readServers(parseConfig(raw, source), includeUnreviewed);
	const unmount = mode === "unmount";
	if (target.agent === "qoder") {
		return planMarkedJson(
			target.qoderMcpPath,
			unmount || !Object.keys(servers).length ? undefined : { mcpServers: servers },
			"同步 Qoder 运行时 MCP 来源",
		);
	}
	const marketplace = planMarkedJson(
		join(target.configDir, ".agents/plugins/marketplace.json"),
		unmount
			? undefined
			: {
					name: "pi-local",
					plugins: [{ name: "pi-bundle", source: { source: "local", path: "./plugins/pi-bundle" } }],
				},
		"同步本地 marketplace 清单",
	);
	const manifest = planMarkedJson(
		join(target.configDir, "plugins/pi-bundle/.codex-plugin/plugin.json"),
		unmount
			? undefined
			: {
					name: "pi-bundle",
					version: "1.0.0",
					description: "Pi skills",
					skills: "./skills",
				},
		"同步 Pi 插件清单",
	);
	const config = planCodexConfig(
		target,
		servers,
		source,
		createHash("sha256")
			.update(raw ?? "")
			.digest("hex"),
		unmount,
	);
	const actions = [...marketplace, ...manifest, ...config];
	// Enabling half of a marketplace can activate someone else's plugin.
	return !unmount && actions.some((entry) => entry.action === "conflict")
		? actions.filter((entry) => entry.action === "conflict")
		: actions;
}

function ensureSame(path: string, expected: FileState): void {
	if (JSON.stringify(readState(path)) !== JSON.stringify(expected)) throw new Error(`挂载计划已过期，请重新规划（${path}）`);
}

function writeAtomic(path: string, content: string, exists: boolean): void {
	mkdirSync(dirname(path), { recursive: true });
	if (!exists) {
		writeFileSync(path, content, { flag: "wx", mode: 0o600 });
		return;
	}
	const staging = `${path}.pi-mount-${randomUUID()}`;
	writeFileSync(staging, content, { flag: "wx", mode: 0o600 });
	try {
		renameSync(staging, path);
	} finally {
		missing(() => unlinkSync(staging));
	}
}

function applySkill(path: string, change: Extract<Change, { kind: "skill" }>): void {
	ensureSame(change.marker, change.markerBefore);
	if (change.source === undefined) {
		unlinkSync(path);
		unlinkSync(change.marker);
		return;
	}
	mkdirSync(dirname(path), { recursive: true });
	symlinkSync(change.source, path, "dir");
	const created = readState(path);
	if (created.kind !== "link" || created.target !== change.source) throw new Error(`软链在挂载期间被替换（${path}）`);
	try {
		writeAtomic(change.marker, json({ target: created.target, identity: created.identity }), false);
	} catch (error) {
		ensureSame(path, created);
		unlinkSync(path);
		throw error;
	}
}

function applyChanges(actions: readonly MountAction[], kind: Change["kind"]): void {
	for (const { path, change } of actions) {
		if (change?.kind !== kind) continue;
		ensureSame(path, change.before);
		if (change.kind === "skill") applySkill(path, change);
		else if (change.after === undefined) unlinkSync(path);
		else writeAtomic(path, change.after, change.before.kind === "file");
	}
}

export function applySkillMounts(actions: readonly MountAction[]): void {
	applyChanges(actions, "skill");
}

export function applyMcpBlocks(actions: readonly MountAction[]): void {
	applyChanges(actions, "file");
}

export function qoderMountPath(agentDir: string, profile: string): string {
	// Encode because the profile name is an external config key, not a path segment.
	return join(agentDir, "mounts", encodeURIComponent(profile) + ".qoder-mcp.json");
}

export function resolveMountedCodexHome(configDir: string | undefined): string | undefined {
	if (!configDir) return undefined;
	const manifest = readState(join(configDir, ".agents/plugins/marketplace.json"));
	if (manifest.kind !== "file") return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(manifest.content);
	} catch {
		return undefined;
	}
	if (!object(parsed) || parsed._piManaged !== true || parsed.name !== "pi-local") return undefined;
	const config = readState(join(configDir, "config.toml"));
	return config.kind === "file" && config.content.includes(begin) ? configDir : undefined;
}

export interface PreparedQoderMcp {
	path: string;
	servers: MountedMcpServers;
}

export function prepareQoderMcp(agentDir: string, profile: string, runDir: string): PreparedQoderMcp | undefined {
	const source = qoderMountPath(agentDir, profile);
	const definitions = readMountedQoderMcp(source);
	if (!definitions) return undefined;
	const servers = Object.fromEntries(Object.entries(definitions).map(([name, server]) => [name, withEnvAdapter(server)]));
	const path = join(runDir, "config", "mcp.json");
	// Pin the same reviewed server set for SDK and exec fallback, even if a user remounts mid-run.
	const plan = planMarkedJson(path, { mcpServers: servers }, "固定本次尝试的 MCP 配置");
	if (plan.some((entry) => entry.action === "conflict")) throw new Error(`MCP 运行配置冲突（${path}）`);
	applyMcpBlocks(plan);
	return { path, servers };
}

export function readMountedQoderMcp(path: string): MountedMcpServers | undefined {
	const state = readState(path);
	if (state.kind === "missing") return undefined;
	if (state.kind !== "file") throw new Error(`MCP 挂载文件冲突（${path}）`);
	const value = parseConfig(state.content, path);
	if (!object(value) || value._piManaged !== true) throw new Error(`MCP 挂载文件缺少标记（${path}）`);
	return readServers(value, true);
}
