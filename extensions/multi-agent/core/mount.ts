/**
 * Pi owns the source files, while each CLI owns its configuration root.
 *
 * 边界（B4）：本模块只做「存量清理 + 派发前的 MCP 名单过滤」，**不再向对方 home 注入任何文件**
 * （默认 mount=none；共享 skills 走只读根，见 core/argv.ts）。
 * 所有权判定一律以 Pi 留下的 marker 为准（`_piManaged` / `.pi-multi-agent/skill-links` 记录）；
 * 旧/未知 marker 视为用户所有，只报 conflict 绝不删。清理是不可逆操作，apply 前必须
 * 经 `backupMountChanges` 把 before 字节与软链身份存进 `<configDir>/backup-<ts>/manifest.json`。
 * 契约方：ui/mount-command.ts（清理唯一入口）、run/orchestrator.ts（派发热路径：
 * `resolveCodexLaunchHome` 的 auth.json 前置校验、`prepareQoderMcp` 的 per-attempt 快照）。
 */
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export type MountMode = "prune" | "unmount";
export interface MountTarget {
	agent: "codex" | "qoder";
	configDir: string;
	qoderMcpPath: string;
}
type FileState = { kind: "missing" | "other" } | { kind: "file"; content: string } | { kind: "link"; target: string; identity: string };
type Change =
	{ kind: "file"; before: FileState; after?: string } | { kind: "skill"; marker: string; before: FileState; markerBefore: FileState };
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

function safeNames(path: string): string[] {
	if (!plainParents(join(path, "entry"))) return [];
	return (missing(() => readdirSync(path)) ?? []).filter((name) => safeName.test(name)).sort();
}

function object(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// marker 是所有权唯一证据：认不出来的内容一律按"用户所有"处理，宁可 conflict 不误删。
function skillMarkerRecord(state: FileState): { target: string; identity: string } | undefined {
	if (state.kind !== "file") return undefined;
	try {
		const value: unknown = JSON.parse(state.content);
		return object(value) && typeof value.target === "string" && typeof value.identity === "string"
			? { target: value.target, identity: value.identity }
			: undefined;
	} catch {
		return undefined;
	}
}

// 清理只有删除方向：link 与 marker 的身份必须与 Pi 当初写入的记录完全一致才算 Pi 所有。
// prune 只收「源已消失」的悬空链接（日常保养）；unmount 收走全部 Pi 记录过的链接（退役）。
function planSkillCleanup(path: string, marker: string, mode: MountMode): MountAction[] {
	const before = readState(path);
	const markerBefore = readState(marker);
	if (before.kind === "missing" && markerBefore.kind === "missing") return [];
	const record = skillMarkerRecord(markerBefore);
	// Link identity distinguishes a user-replaced link even if it points at the same Pi skill.
	const ownedLink =
		before.kind === "link" && record !== undefined && record.target === before.target && record.identity === before.identity;
	const orphanMarker = before.kind === "missing" && record !== undefined;
	if (!ownedLink && !orphanMarker) return [conflict(path, "软链或标记无法识别（旧版/用户所有），拒绝清理")];
	if (mode === "prune" && ownedLink && before.kind === "link" && missing(() => statSync(before.target)) !== undefined) return [];
	return [
		{
			action: "delete",
			path,
			reason: orphanMarker ? "移除遗留的 Pi skill 标记" : "移除 Pi 标记的 skill 软链",
			change: { kind: "skill", marker, before, markerBefore },
		},
	];
}

export function planSkillMounts(target: MountTarget, mode: MountMode): MountAction[] {
	const skillDir = target.agent === "codex" ? join(target.configDir, "plugins/pi-bundle/skills") : join(target.configDir, "skills");
	const markerDir = join(target.configDir, ".pi-multi-agent/skill-links");
	return safeNames(markerDir).flatMap((name) => planSkillCleanup(join(skillDir, name), join(markerDir, name), mode));
}

function parseConfig(text: string, path: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		// Native JSON diagnostics can echo literal credentials from a malformed source file.
		throw new Error(`MCP 配置 JSON 无效（${path}）`);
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

// 清理方向 desired 恒为 undefined：只有带 `_piManaged` 的文件才删，其余一律 conflict（用户所有）。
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

// 托管块标记只存在于历史注入产物里；清理时按同一对标记定位并整块摘除，摘除后还原原始字节。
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

function planCodexConfig(target: MountTarget): MountAction[] {
	const path = join(target.configDir, "config.toml");
	const before = readState(path);
	if (before.kind !== "file" && before.kind !== "missing") return [conflict(path, "配置不是普通文件")];
	const content = before.kind === "file" ? before.content : "";
	const outside = outsideBlock(content);
	if (outside === undefined) return [conflict(path, "托管块标记不完整或重复")];
	const desired = outside || (content === outside && before.kind === "file" ? "" : undefined);
	return fileChange(path, before, desired, "移除托管 TOML 块");
}

// MCP 清理不区分 prune/unmount：托管产物（marketplace/plugin/config.toml 块/挂载文件）整体退役。
export function planMcpBlocks(target: MountTarget): MountAction[] {
	if (target.agent === "qoder") {
		return planMarkedJson(target.qoderMcpPath, undefined, "移除已退役的 Qoder MCP 挂载文件");
	}
	const marketplace = planMarkedJson(
		join(target.configDir, ".agents/plugins/marketplace.json"),
		undefined,
		"移除 Pi 托管的 marketplace 清单",
	);
	const manifest = planMarkedJson(join(target.configDir, "plugins/pi-bundle/.codex-plugin/plugin.json"), undefined, "移除 Pi 插件清单");
	return [...marketplace, ...manifest, ...planCodexConfig(target)];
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
	if (change.before.kind === "link") unlinkSync(path);
	if (change.markerBefore.kind === "file") unlinkSync(change.marker);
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

/**
 * apply 前的强制备份：manifest 存 before 字节（文件内容）与软链 {target, identity}。
 * 清理是不可逆的，而托管块之外还可能混着用户手写内容——没有备份就只能靠现场还原。
 * 返回 manifest 路径；没有实质变更时不建目录（保证"跑两遍第二遍无变更"也不留垃圾）。
 */
export function backupMountChanges(target: MountTarget, actions: readonly MountAction[]): string | undefined {
	const pending = actions.filter((entry) => entry.change !== undefined);
	if (!pending.length) return undefined;
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const directory = join(target.configDir, `backup-${stamp}`);
	const manifestPath = join(directory, "manifest.json");
	mkdirSync(directory, { recursive: true });
	writeFileSync(
		manifestPath,
		json({
			createdAt: new Date().toISOString(),
			agent: target.agent,
			entries: pending.flatMap(({ path, change }) => (change === undefined ? [] : [{ path, ...change }])),
		}),
		{ mode: 0o600 },
	);
	return manifestPath;
}

export function qoderMountPath(agentDir: string, profile: string): string {
	// Encode because the profile name is an external config key, not a path segment.
	return join(agentDir, "mounts", encodeURIComponent(profile) + ".qoder-mcp.json");
}

/**
 * 派发前置校验（不是兼容层）：configDir 要直通 CODEX_HOME，必须先确认里面有登录态。
 * 没有 auth.json 说明这个 profile 目录从没登录过——直通会让 codex 以未登录身份启动，
 * 表现为整轮 401；此时退回默认 home（返回 undefined，由 runner 不设 CODEX_HOME）。
 */
export function resolveCodexLaunchHome(configDir: string | undefined): string | undefined {
	if (!configDir) return undefined;
	return missing(() => statSync(join(configDir, "auth.json")))?.isFile() ? configDir : undefined;
}

export interface PreparedQoderMcp {
	path: string;
	servers: MountedMcpServers;
}

// Keep variable expansion in the MCP subprocess boundary. Qoder's documented
// configuration only promises literal env values.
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

function readReviewedServers(agentDir: string): MountedMcpServers {
	const source = join(agentDir, "mcp.json");
	const raw = missing(() => readFileSync(source, "utf8"));
	return raw === undefined ? {} : readServers(parseConfig(raw, source), false);
}

/**
 * withMcp 名单校验（派发边界，只在这里做一次）：未知名字必须当场报错。
 * 静默丢弃会让调用方以为 MCP 已可用，直到任务运行时才暴露缺失（I-036 的同款坑）。
 * 未审核（trust=unreviewed）的 server 不在候选里，请求它同样报"未知名字"。
 */
export function checkMcpRequest(agentDir: string, requested: readonly string[]): string | undefined {
	let reviewed: MountedMcpServers;
	try {
		reviewed = readReviewedServers(agentDir);
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	const unknown = requested.filter((name) => !(name in reviewed));
	return unknown.length ? `withMcp 含未知名字：${unknown.join("、")}（不在 <AGENT_DIR>/mcp.json 的已审核 mcpServers 里）` : undefined;
}

/**
 * qoder 的 per-attempt MCP 快照：servers 从 `<AGENT_DIR>/mcp.json` 按 withMcp 名单过滤。
 * 默认（名单为空）不投递任何 MCP——mount=none 之后不再有 profile 级挂载文件。
 * 名单合法性由派发边界的 checkMcpRequest 保证，这里不重复校验（同进程内信任类型与前置闸门）。
 */
export function prepareQoderMcp(agentDir: string, runDir: string, requested: readonly string[]): PreparedQoderMcp | undefined {
	if (!requested.length) return undefined;
	const reviewed = readReviewedServers(agentDir);
	const servers = Object.fromEntries(
		Object.entries(reviewed)
			.filter(([name]) => requested.includes(name))
			.map(([name, server]) => [name, withEnvAdapter(server)]),
	);
	if (!Object.keys(servers).length) return undefined;
	const path = join(runDir, "config", "mcp.json");
	// Pin the same reviewed server set for SDK and exec fallback, even if mcp.json changes mid-run.
	const plan = planMarkedJson(path, { mcpServers: servers }, "固定本次尝试的 MCP 配置");
	if (plan.some((entry) => entry.action === "conflict")) throw new Error(`MCP 运行配置冲突（${path}）`);
	applyMcpBlocks(plan);
	return { path, servers };
}
