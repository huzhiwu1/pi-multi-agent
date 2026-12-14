import { validateConfig } from "./schema/validate.js";
import type { AgentName, AgentProfile, AgentsConfig, ProfileModel } from "./types.js";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { AGENT_DIR, QODER_EFFORT, QODER_MODEL, DEFAULT_BRIEF_LIMITS, agentsFile } from "./config.js";
import { spawnSync } from "node:child_process";
import { basename, join, resolve } from "node:path";
import { fileVersionOf } from "./tail-read.js";
import { rememberBounded } from "./sys.js";
import { homedir } from "node:os";

/**
 * 外部 agent CLI 的入口解析。**不写死路径**——按四层优先级在运行时决定：
 *   1) 调用方传的 binPath（Pi 可以自己 bash 探测后传进来）
 *   2) 环境变量 PI_QODER_BIN / PI_CODEX_BIN
 *   3) ~/.pi/agent/agents.json 里保存的路径（/agent bin qoder <path> 写入）
 *   4) 运行时发现：PATH（command -v）→ 常见目录 → 版本化目录取最新
 * 找不到就返回 undefined，由调用方给出可操作的报错（而不是 spawn ENOENT）。
 */
export const binCache = new Map<string, string | undefined>();
export type BriefLimits = typeof DEFAULT_BRIEF_LIMITS;
export type CheckedAgentProfile = AgentProfile & { transport?: string; sandbox?: string };
export type CheckedAgentsConfig = AgentsConfig & {
	limits?: Partial<BriefLimits>;
	profiles?: Record<string, CheckedAgentProfile>;
};

export function checkAgentsConfig() {
	let config: unknown;
	try {
		config = JSON.parse(readFileSync(agentsFile(), "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") config = {};
		else return { config: {} as CheckedAgentsConfig, errors: [`agents.json: ${String(error)}`], warnings: [] as string[] };
	}
	const diagnostics = validateConfig(config);
	return { config: diagnostics.errors.length ? {} : (config as CheckedAgentsConfig), ...diagnostics };
}

export function loadAgentsConfig(): CheckedAgentsConfig {
	return checkAgentsConfig().config;
}

/**
 * 把本机账户清单写成一行提示（进 delegate 的工具 schema）。
 *
 * 只列**事实字段**：agent、模型、思考强度、上下文窗口。不写推荐、不写"谁更适合什么"——
 * 各家注册的账户与模型都不一样，任何能力判断都是对这一台机器的假设，写进提示词就成了偏向。
 * 用哪个账户由模型按当前任务自己判断（账户机制见 `ui/prompts.ts` 的选路小节）。
 *
 * 使用次数不进这里：它是给人看的（`/agent profile list`），模型侧只需要知道有哪些可选。
 */
export function formatProfileHint(cfg: CheckedAgentsConfig): string {
	const rows = Object.entries(cfg.profiles ?? {}).map(([name, profile]) => {
		const bits = [profile.agent, profile.model, profile.effort ? `effort ${profile.effort}` : ""].filter(Boolean);
		// 1M 比 "1000k" 好读；其余按 k 取整（上下文窗口通常 128k~1M）。
		if (profile.contextWindow)
			bits.push(
				profile.contextWindow >= 1_000_000
					? `${profile.contextWindow / 1_000_000}M 上下文`
					: `${Math.round(profile.contextWindow / 1000)}k 上下文`,
			);
		return `${name}${bits.length ? `（${bits.join(" · ")}）` : ""}`;
	});
	const defaults = Object.entries(cfg.defaults ?? {})
		.map(([agent, name]) => `${agent}→${name}`)
		.join("、");
	return `本机已注册：${rows.join("、") || "无"}${defaults ? `；默认 ${defaults}` : ""}。`;
}

export function resolveBriefLimits(config: CheckedAgentsConfig): BriefLimits {
	return { ...DEFAULT_BRIEF_LIMITS, ...config.limits };
}

export function saveAgentsConfig(cfg: AgentsConfig): void {
	mkdirSync(AGENT_DIR, { recursive: true });
	writeFileSync(agentsFile(), `${JSON.stringify(cfg, null, 2)}\n`);
	binCache.clear();
}

export function saveAgentsBin(agent: AgentName, bin: string): void {
	try {
		const { config: cfg, errors } = checkAgentsConfig();
		if (errors.length) return;
		cfg[agent] = { ...(cfg[agent] ?? {}), bin };
		saveAgentsConfig(cfg);
	} catch {
		/* 写失败不影响本次调用 */
	}
}

/** `profile` 参数可以是 profile 名，也可以是 agent 名（codex/qoder） */
export function pickProfile(nameOrAgent?: string, injected?: AgentsConfig): { name: string; profile: CheckedAgentProfile; error?: string } {
	const cfg = injected ?? loadAgentsConfig();
	const profiles = cfg.profiles ?? {};
	const defaults = cfg.defaults ?? {};
	const key = (nameOrAgent ?? "").trim();
	if (key && profiles[key]) return { name: key, profile: profiles[key] };
	if (key === "qoder" || key === "codex") {
		const d = defaults[key];
		if (d && profiles[d]?.agent === key) return { name: d, profile: profiles[d] };
		// defaults 漏写但注册过该 agent 的 profile：用第一个，不必让用户再补 defaults
		const registered = Object.entries(profiles).find(([, profile]) => profile.agent === key);
		if (registered) return { name: registered[0], profile: registered[1] };
		// qoder 未注册就报错，不再豁然调起 CLI：家机「只用 codex」时误传 agent:"qoder" 会白烧 credits
		if (key === "qoder")
			return {
				name: key,
				profile: { agent: "qoder" },
				error: `这台机器没有注册 qoder profile：先用 /agent profile add qoder-fe ... 注册，或显式指定 profile（现有：${Object.keys(profiles).join(", ") || "无"}）`,
			};
		return { name: key, profile: { agent: key, bin: cfg[key]?.bin } };
	}
	// 未知 profile 名必须报错，不能悄悄回落到默认 codex（否则 delegate({profile:"qoder-xx"}) 会在 codex 上跑）
	if (key)
		return {
			name: key,
			profile: { agent: "codex" },
			error: `未知 profile "${key}"：先用 /agent profile add 注册（现有：${Object.keys(profiles).join(", ") || "无"}）`,
		};
	// 以下只处理「完全没给 profile/agent」的默认回落
	const fallback = defaults.codex;
	if (fallback && profiles[fallback]?.agent === "codex") return { name: fallback, profile: profiles[fallback] };
	return { name: "codex", profile: { agent: "codex", bin: cfg.codex?.bin } };
}

export function execOk(p: string): boolean {
	try {
		const st = statSync(p);
		return st.isFile() && (st.mode & 0o111) !== 0;
	} catch {
		return false;
	}
}

/** PATH 里找（command -v） */
export function whichBin(name: string): string | undefined {
	try {
		const r = spawnSync("bash", ["-lc", `command -v ${name}`], { encoding: "utf8", timeout: 5000 });
		const out = (r.stdout ?? "").trim().split("\n")[0];
		return out && execOk(out) ? out : undefined;
	} catch {
		return undefined;
	}
}

/** 版本化目录（如 ~/.qoder-cn/bin/qoderclicn/ 下放 qoderclicn-1.1.104）取最新的可执行文件 */
export function newestInDir(dir: string, base: string): string | undefined {
	try {
		const hits = readdirSync(dir)
			.filter((f) => f === base || f.startsWith(`${base}-`))
			.map((f) => join(dir, f))
			.filter(execOk);
		hits.sort();
		return hits.at(-1);
	} catch {
		return undefined;
	}
}

/** 非穷举的"提示目录"：只用来少一次手填，不当作事实来源 */
export function hintDirs(agent: AgentName): { file: string; dir?: string }[] {
	const home = homedir();
	if (agent === "qoder") {
		return [
			{ file: join(home, ".local/bin/qoderclicn") },
			{ file: join(home, ".qodersec/bin/qoderclicn") },
			{ file: join(home, ".qoder-cn/bin/qoderclicn") },
			{ file: join(home, ".qoder-cn/bin/qoderclicn"), dir: join(home, ".qoder-cn/bin/qoderclicn") },
			{ file: "/usr/local/bin/qoderclicn" },
			{ file: "/opt/homebrew/bin/qoderclicn" },
		];
	}
	return [
		{ file: join(home, ".local/bin/codex") },
		{ file: "/usr/local/bin/codex" },
		{ file: "/opt/homebrew/bin/codex" },
		{ file: "/usr/bin/codex" },
	];
}

/** 探测所有能找到的候选（给 /agent bin 与报错信息用） */
export function discoverBins(agent: AgentName): string[] {
	const names = agent === "qoder" ? ["qoderclicn", "qoder"] : ["codex"];
	const found: string[] = [];
	for (const n of names) {
		const p = whichBin(n);
		if (p) found.push(`${p} (PATH)`);
	}
	for (const h of hintDirs(agent)) {
		if (!h.dir && execOk(h.file)) found.push(h.file);
		if (h.dir) {
			const p = newestInDir(h.dir, basename(h.file));
			if (p) found.push(`${p} (版本目录)`);
		}
	}
	return [...new Set(found)];
}

/**
 * 新版 codex 以 self-update 包形式落在 `~/.codex/packages/…/releases/<版本>/bin/codex`，
 * 而 PATH 里的入口可能更旧。模型元数据（新模型能不能用）跟着版本走，
 * 所以这一层必须参与择优，否则会出现"终端里能用、我们派发报 model metadata not found"。
 */
function newestCodexRelease(): string | undefined {
	const root = join(homedir(), ".codex/packages/app-server-daemon/releases");
	try {
		const versions = (readdirSync(root) as string[])
			.filter((entry) => /^\d+\.\d+\.\d+/.test(entry))
			.sort((a, b) => {
				const left = a.split(".").map(Number);
				const right = b.split(".").map(Number);
				for (let i = 0; i < 3; i += 1) if (left[i] !== right[i]) return left[i] - right[i];
				return 0;
			})
			.reverse();
		for (const version of versions) {
			const candidate = join(root, version, "bin", "codex");
			if (execOk(candidate)) return candidate;
		}
	} catch {
		/* 没有 self-update 包布局 */
	}
	return undefined;
}

/**
 * 多份安装并存时选**版本最新**的那个：本机 PATH 里的 codex 是 0.164（不认识 gpt-6.2-sol 的模型元数据），
 * 而 ~/.codex/packages/app-server-daemon/releases/ 下有 0.174/0.175。只按 PATH 命中的话，
 * 用户在新终端里能用的模型，被我们派发时会报 `Model metadata not found` / `model_not_in_accessible_catalog`。
 */
function newestByVersion(candidates: string[]): string | undefined {
	const unique = [...new Set(candidates.filter(Boolean))];
	if (unique.length <= 1) return unique[0];
	const versionOf = (bin: string): number[] => {
		const out = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 5000 });
		const match = `${out.stdout ?? ""}${out.stderr ?? ""}`.match(/(\d+)\.(\d+)\.(\d+)/);
		return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : [0, 0, 0];
	};
	let best = unique[0];
	let bestVersion = versionOf(best);
	for (const candidate of unique.slice(1)) {
		const version = versionOf(candidate);
		const newer = version.some((part, index) => {
			const incumbent = bestVersion[index] ?? 0;
			return index === version.findIndex((value, i) => value !== (bestVersion[i] ?? 0)) && part > incumbent;
		});
		if (newer) {
			best = candidate;
			bestVersion = version;
		}
	}
	return best;
}

export function resolveBin(agent: AgentName, override?: string): string | undefined {
	if (override && execOk(override)) return override;
	const env = agent === "qoder" ? process.env.PI_QODER_BIN : process.env.PI_CODEX_BIN;
	if (env) return execOk(env) ? env : (whichBin(env) ?? env);
	const saved = loadAgentsConfig()[agent]?.bin as string | undefined;
	if (saved && (execOk(saved) || whichBin(saved))) return execOk(saved) ? saved : (whichBin(saved) as string);
	if (binCache.has(agent)) return binCache.get(agent);
	const names = agent === "qoder" ? ["qoderclicn", "qoder"] : ["codex"];
	const candidates: string[] = [];
	for (const n of names) {
		const found = whichBin(n);
		if (found) candidates.push(found);
	}
	for (const h of hintDirs(agent)) {
		const found = !h.dir ? (execOk(h.file) ? h.file : undefined) : newestInDir(h.dir, basename(h.file));
		if (found) candidates.push(found);
	}
	if (agent === "codex") {
		const release = newestCodexRelease();
		if (release) candidates.push(release);
	}
	let hit = newestByVersion(candidates);
	// 最后兜底：系统 PATH 里叫这个名字（交给 spawn 自己解）
	hit ??= names[0];
	binCache.set(agent, hit);
	return hit;
}

/**
 * 本项目**不维护**模型与思考强度白名单：档位是厂商 provider 自己的选项
 * （qoder 从 `--reasoning-effort` 的合法集合、codex 从模型表里每个模型的支持档位读，见 core/model-catalog.ts），
 * 我们只负责把用户选中的值存下来、原样传给 CLI。
 * 曾经这里有一张 EFFORT_LEVELS 表并参与校验，结果同时漏了 qoder 的 ultracode/auto/none、
 * 又塞给它不认的 minimal/ultra——统一层只会不断和厂商脱节。
 */

/**
 * 模型档位解析优先级（高 → 低）：
 *   1) 任务级（delegate 的 model/effort）
 *   2) profile 级（agents.json 的 profiles[<名>].model/effort）
 *   3) agent 默认（agents.json 的 models[<agent>]，由 /agent model 写入）
 *   4) 环境变量（PI_CODEX_MODEL/PI_CODEX_EFFORT、PI_QODER_MODEL/PI_QODER_EFFORT）
 *   5) CLI 自己的配置（codex: ~/.codex/config.toml；qoder: 自带默认）—— 我们不加 -m 就是这一层
 * 返回 source 仅用于给人和日志看，不影响行为。
 */
export function resolveModelSpec(
	agent: AgentName,
	task: { model?: string; effort?: string } = {},
	profile: { model?: string; effort?: string; models?: Record<string, ProfileModel>; strictModels?: boolean } = {},
	env: { model?: string; effort?: string } = {},
	cfg: AgentsConfig = loadAgentsConfig(),
	/** 角色声明（`roles/*.md` 或上游 `.pi/agents/*.md` 的 model/thinking）。优先级：task > role > profile。 */
	role: { model?: string; effort?: string } = {},
) {
	const saved = cfg.models?.[agent] ?? {};
	// 模型目录：一个账户可以开多个模型，任务用别名选（luna / deepseek / qwen3.8 …）
	const catalog = profile.models ?? {};
	const picked = task.model && catalog[task.model] ? catalog[task.model] : undefined;
	const taskModel = picked?.model ?? task.model;
	const taskEffort = task.effort ?? picked?.effort;
	const model = taskModel ?? role.model ?? profile.model ?? saved.model ?? env.model;
	const effort = taskEffort ?? role.effort ?? profile.effort ?? saved.effort ?? env.effort;
	const source =
		taskModel || taskEffort
			? "task"
			: role.model || role.effort
				? "role"
				: profile.model || profile.effort
					? "profile"
					: saved.model || saved.effort
						? "agents.json"
						: env.model || env.effort
							? "env"
							: "cli-config";
	return { model: model || undefined, effort: effort || undefined, source };
}

/** 写入 agent 默认档位；model/effort 传空就删除该字段（两项都空则删掉整个 agent 条目） */
export function saveAgentModel(agent: AgentName, choice: { model?: string; effort?: string }): AgentsConfig {
	const cfg = loadAgentsConfig();
	const models = (cfg.models ??= {});
	const next: { model?: string; effort?: string } = { ...(models[agent] ?? {}) };
	if (choice.model !== undefined) {
		if (choice.model) next.model = choice.model;
		else delete next.model;
	}
	if (choice.effort !== undefined) {
		if (choice.effort) next.effort = choice.effort;
		else delete next.effort;
	}
	if (next.model || next.effort) models[agent] = next;
	else delete models[agent];
	if (!Object.keys(models).length) delete cfg.models;
	saveAgentsConfig(cfg);
	return cfg;
}

/** 人可读的当前档位（/agent model 无参时打印） */
export function describeAgentModel(agent: AgentName): string {
	const cfg = loadAgentsConfig();
	const saved = cfg.models?.[agent] ?? {};
	const env =
		agent === "codex"
			? { model: process.env.PI_CODEX_MODEL, effort: process.env.PI_CODEX_EFFORT }
			: { model: process.env.PI_QODER_MODEL || QODER_MODEL, effort: process.env.PI_QODER_EFFORT || QODER_EFFORT };
	const resolved = resolveModelSpec(agent, {}, {}, env, cfg);
	const effective = resolved.model
		? `${resolved.model}${resolved.effort ? ` / ${resolved.effort}` : ""}`
		: `（CLI 自身配置；${agent === "codex" ? "~/.codex/config.toml" : "qoder 默认"}）`;
	return [
		`${agent}: ${effective}  ← ${resolved.source}`,
		`  agents.json: ${saved.model ?? "—"}${saved.effort ? ` / ${saved.effort}` : ""}`,
		`  env: ${env.model || "—"}${env.effort ? ` / ${env.effort}` : ""}`,
	].join("\n");
}

/**
 * 读 CLI 自己的配置里**实际生效**的模型与强度。
 * 桥默认不传 `-m`/`-c`，所以「页脚该显示什么模型」的最后一层就是这里：
 * · codex → `~/.codex/config.toml`（model / model_reasoning_effort，可用 CODEX_HOME 覆盖）
 * · qoder → `<configDir>/settings.json`（model.name 与 preferences["qoder/<name>"].reasoning.effort）
 * 读不到就返回空，由调用方标注「未配置」，绝不编造模型名。
 */
export interface CliModelConfig {
	model?: string;
	effort?: string;
	source: string;
}

/**
 * CLI 配置路径：键与内容都绑定"解析后的绝对路径"，`CODEX_HOME` / `configDir` 不同就不会串味。
 */
function cliConfigPath(agent: AgentName, configDir?: string): string {
	const home = homedir();
	if (agent === "codex") return join(process.env.CODEX_HOME || join(home, ".codex"), "config.toml");
	return join(configDir ? resolve(home, configDir.replace(/^~(?=\/|$)/, home)) : join(home, ".qoder-cn"), "settings.json");
}

function parseCliModel(agent: AgentName, path: string): CliModelConfig {
	if (agent === "codex") {
		const text = readFileSync(path, "utf8");
		const model = text.match(/^\s*model\s*=\s*"([^"]+)"/m)?.[1];
		const effort = text.match(/^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m)?.[1];
		return { model, effort, source: "config.toml" };
	}
	const parsed = JSON.parse(readFileSync(path, "utf8"));
	const name = parsed?.model?.name;
	const effort = name ? parsed?.model?.preferences?.[`qoder/${name}`]?.reasoning?.effort : undefined;
	return { model: name, effort, source: "settings.json" };
}

/**
 * 缓存条目：**版本在值里，不在键里**。
 *
 * 键里放版本会让每次改配置都新增一个键，256 条上限下很快把"另一个路径"的条目挤出去
 * （评审 R3：反复编辑 A 会让 B 一直不命中）。键按"agent + 绝对路径"，值记住读到时的版本，
 * 用版本比对决定命中——同一路径只有一个条目，改多少次都只占一条。
 */
const cliModelCache = new Map<string, { version: string; value: CliModelConfig }>();

/** 测试观测：清掉缓存并读当前条数（不导出 Map，避免外部乱写）。 */
export function cliModelCacheSize(): number {
	return cliModelCache.size;
}

export function readCliDefaultModel(agent: AgentName, configDir?: string): CliModelConfig {
	const path = cliConfigPath(agent, configDir);
	const key = `${agent}|${path}`;
	// 预检版本与读内容用同一口径（core/tail-read 的 dev:ino:size:mtimeNs）：
	// 原子替换（换 inode）与同一毫秒原地改写都能识别。
	const version = fileVersionOf(path);
	const hit = cliModelCache.get(key);
	// stat 失败（文件不存在/无权限）时**仍走真读**：让原来的 catch 决定"未配置"，而不是靠缓存猜。
	if (version !== "" && hit !== undefined && hit.version === version) return hit.value;
	try {
		const value = parseCliModel(agent, path);
		if (version !== "") rememberBounded(cliModelCache, key, { version, value });
		return value;
	} catch {
		return { source: "未配置" };
	}
}

/**
 * 一行式档位展示串，供看板/页脚使用：`profile · model · effort high`。
 * 桥没显式传档位时回落到 CLI 自己配置（config.toml / settings.json）；
 * 都没有就写「档位未配置」，不编造模型名。放在 core 是为了让 bridge 也能用，
 * 不必把 ui 的格式化逻辑复制一遍。
 */
export function formatAgentTarget(
	agent: AgentName,
	options: { profile?: string; model?: string; effort?: string; configDir?: string } = {},
): string {
	const needsFallback = !options.model;
	const cli = needsFallback ? readCliDefaultModel(agent, options.configDir) : { model: options.model, effort: options.effort };
	const effort = options.effort ?? cli.effort;
	// 第一段必须是**账户或 agent 名**：没配 profile 且读不到 CLI 配置时（CI/新机器），
	// 原来这一行会变成「● 档位未配置 · scan」——看板看不出是哪个 agent 在跑。
	// 本机测不出来，因为本机有 ~/.codex/config.toml，模型名恰好顶在这个位置（CI 红了两天）。
	return [options.profile || agent, cli.model ?? "档位未配置", effort ? `effort ${effort}` : ""].filter(Boolean).join(" · ");
}
