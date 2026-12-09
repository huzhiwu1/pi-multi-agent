/**
 * CLI 帮助随安装版本和子命令变化，维护固定旗标表容易在升级后误判。
 * 探测结果给 argv 预检使用，落盘缓存把重复派发的探测成本压到零子进程。
 * 自定义启动器是否允许探测由 argv 入口决定，因为帮助参数可能真启动一次任务。
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { AGENT_DIR } from "./config.js";
import type { AgentName } from "./types.js";

interface HelpScope {
	flags: Record<string, 0 | 1>;
	commands: string[];
}

export type AgentCapabilities =
	| {
			supported: true;
			version: string;
			resolvedBin: string;
			root: HelpScope;
			exec?: HelpScope;
			subcommands: Record<string, HelpScope>;
	  }
	| { supported: false; reason: string };

interface ProbeOptions {
	agent: AgentName;
	bin: string;
	versionArgs?: readonly string[];
	timeoutMs?: number;
	cachePath?: string;
}

const run = promisify(execFile);

async function resolveExecutable(bin: string): Promise<string> {
	const candidates =
		isAbsolute(bin) || bin.includes("/")
			? [resolve(bin)]
			: (process.env.PATH ?? "").split(delimiter).map((directory) => resolve(directory, bin));
	for (const candidate of candidates) {
		try {
			await access(candidate, constants.X_OK);
			if ((await stat(candidate)).isFile()) return await realpath(candidate);
		} catch {
			continue;
		}
	}
	throw new Error(`找不到可执行文件 ${bin}`);
}

export function parseHelp(help: string): HelpScope {
	const flags: HelpScope["flags"] = {};
	const commands: string[] = [];
	let inCommands = false;
	for (const line of help.split("\n")) {
		if (/^\S/.test(line)) inCommands = /^Commands\s*:/i.test(line);
		const option = line.match(/^\s+(--[\w-]+|-[\w])(?:,?\s+(--[\w-]+|-[\w]))?(?:[ =](?:<[^>]+>|\[[^\]]+\]))?/);
		if (option) {
			const arity = /[[<=]/.test(option[0]) ? 1 : 0;
			for (const flag of option.slice(1)) if (flag) flags[flag] = arity;
		} else if (inCommands) {
			const name = line.match(/^\s+([\w-]+)(?:\s{2,}|\s*$)/)?.[1];
			if (name) commands.push(name);
		}
	}
	if (!/^\s*usage\s*:/im.test(help) || (!Object.keys(flags).length && !commands.length)) {
		throw new Error("无法解析 --help 输出");
	}
	return { flags, commands };
}

type CachedCapabilities = Extract<AgentCapabilities, { supported: true }>;

async function readCached(path: string): Promise<Record<string, CachedCapabilities>> {
	try {
		const data = JSON.parse(await readFile(path, "utf8"));
		return data && typeof data === "object" && !Array.isArray(data) ? data : {};
	} catch {
		return {};
	}
}

function validScope(scope: HelpScope | undefined): boolean {
	return (
		!!scope && Array.isArray(scope.commands) && !!scope.flags && Object.values(scope.flags).every((arity) => arity === 0 || arity === 1)
	);
}

let cacheWrites = Promise.resolve();
function storeCached(path: string, key: string, value: CachedCapabilities): Promise<void> {
	cacheWrites = cacheWrites.then(async () => {
		const temporaryPath = `${path}.${randomUUID()}.tmp`;
		try {
			await mkdir(dirname(path), { recursive: true });
			const entries = await readCached(path);
			entries[key] = value;
			await writeFile(temporaryPath, JSON.stringify(entries), { mode: 0o600 });
			await rename(temporaryPath, path);
		} catch {
			await unlink(temporaryPath).catch(() => {});
		}
	});
	return cacheWrites;
}

export async function probeAgentCapabilities({
	agent,
	bin,
	versionArgs = ["--version"],
	timeoutMs = 1500,
	cachePath = join(AGENT_DIR, "capabilities.json"),
}: ProbeOptions): Promise<AgentCapabilities> {
	try {
		const resolvedBin = await resolveExecutable(bin);
		const { mtimeMs, size } = await stat(resolvedBin);
		// 同名命令可指向不同安装，符号链接也可被重定向。按真实路径区分，mtime 与 size 让原地更新失效。
		// 先查缓存再执行 --version，否则每次命中也会启动子进程。
		const key = JSON.stringify([2, agent, resolvedBin, mtimeMs, size, versionArgs]);
		const cached = (await readCached(cachePath))[key];
		if (
			cached?.supported === true &&
			typeof cached.version === "string" &&
			cached.version &&
			cached.resolvedBin === resolvedBin &&
			validScope(cached.root) &&
			cached.subcommands &&
			Object.values(cached.subcommands).every(validScope) &&
			(!cached.exec || validScope(cached.exec))
		)
			return cached;
		const invoke = async (args: readonly string[]) => {
			const { stdout, stderr } = await run(resolvedBin, [...args], { cwd: tmpdir(), timeout: timeoutMs, killSignal: "SIGKILL" });
			// 去掉 ANSI 转义：help 里常有颜色控制符，直接比对会永远不相等。
			// 用 includes 判定而不是正则字面量——eslint 的 no-control-regex 会拒绝带控制字符的正则。
			const stripAnsi = (text: string) => {
				let out = "";
				for (let i = 0; i < text.length; i++) {
					if (text.charCodeAt(i) === 27) {
						while (i < text.length && text[i] !== "m") i++;
						continue;
					}
					out += text[i];
				}
				return out;
			};
			return stripAnsi(stdout.trim() || stderr.trim());
		};
		const version = await invoke(versionArgs);
		if (!/^(?:[\w.-]+ +)*v?\d+\.\d+[\w.+-]*$/i.test(version)) throw new Error("无法解析 --version 输出");
		const root = parseHelp(await invoke(["--help"]));
		const exec = agent === "codex" && root.commands.includes("exec") ? parseHelp(await invoke(["exec", "--help"])) : undefined;
		if (agent === "codex" && !exec) throw new Error("无法探测 Codex exec 子命令");
		const subcommands = Object.fromEntries(
			await Promise.all(
				(exec?.commands ?? [])
					.filter((command) => command === "resume" || command === "fork")
					.map(async (command) => [command, parseHelp(await invoke(["exec", command, "--help"]))] as const),
			),
		);
		const result: CachedCapabilities = { supported: true, version, resolvedBin, root, ...(exec ? { exec } : {}), subcommands };
		await storeCached(cachePath, key, result);
		return result;
	} catch (error) {
		return { supported: false, reason: (error as { killed?: boolean }).killed ? `探测超时（${timeoutMs} ms）` : String(error) };
	}
}
