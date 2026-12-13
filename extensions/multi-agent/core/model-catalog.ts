/**
 * 模型与思考强度的能力来源：**CLI 说支持什么，就显示什么**，本项目不再维护统一白名单。
 *
 * 为什么（实测 2026-12-09）：
 *   qoder `--reasoning-effort bogus` → "Valid values are: auto, none, low, medium, high, xhigh, max, ultracode"
 *   而曾经硬编码的 minimal/low/…/max/ultra 既漏了 ultracode/auto/none，
 *   又提供了 qoder 不认的 minimal 和只属于 codex 的 ultra。统一层只能靠人肉对表，越修越歪。
 *
 * 与 `core/capabilities.ts` 的分工：那个探的是"CLI 有哪些旗标"（argv 预检用），
 * 这个探的是"CLI 有哪些模型/档位"（选择框用），缓存文件也分开。
 *
 * 风险：强度是从 CLI 的错误文案里解析的，属未承诺接口——解析不到就返回空，
 * 调用方回落到兜底展示表，不会崩；CLI 升级会让版本号变，缓存自然失效。
 */
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { AGENT_DIR } from "./config.js";
import { homedir } from "node:os";

export interface ModelCatalog {
	models: string[];
	efforts: string[];
}

type CacheEntry = ModelCatalog & {
	version: string;
	/** 被服务器明确拒过的模型：key 是模型名，value 是拒绝原因（本地实测，缓存里只增不减，除非换账号/套餐） */
	unavailable?: Record<string, string>;
};
type CacheFile = Record<string, CacheEntry>;

const CACHE_FILE = join(AGENT_DIR, "model-catalog.json");

function readCache(): CacheFile {
	try {
		const data = JSON.parse(readFileSync(CACHE_FILE, "utf8"));
		return data && typeof data === "object" && !Array.isArray(data) ? (data as CacheFile) : {};
	} catch {
		return {};
	}
}

function writeCache(cache: CacheFile): void {
	try {
		mkdirSync(AGENT_DIR, { recursive: true });
		writeFileSync(CACHE_FILE, `${JSON.stringify(cache, null, 2)}\n`, { mode: 0o600 });
	} catch {
		/* 缓存写不进去不算故障：下次重新探测 */
	}
}

/**
 * 版本号缓存：catalogFor 每条路径都会调它，而 spawnSync 是一次真实进程启动（~10-40ms）。
 * 能力探测本身就是"第二次该便宜"的环节，这里却每次重新起进程——用 (路径,mtime,大小) 做键：
 * 既不依赖 mtime 精度，也能在二进制被升级/替换时立刻失效（同一次会话内不再重复 spawn）。
 */
const VERSION_CACHE = new Map<string, string>();

export function cliVersion(bin: string, env?: NodeJS.ProcessEnv): string {
	let stamp = bin;
	try {
		// 用纳秒 mtime：同一秒内被替换（升级/测试重写）也要能失效，秒级精度会漏
		// ctimeNs/ino 也要进键：只按 mtime+size，遇到"同尺寸复制、且刻意保留 mtime"的替换会读到旧版本
		const stat = statSync(bin, { bigint: true });
		stamp = `${bin}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}:${stat.size}`;
	} catch {
		/* 拿不到 stat（非文件路径/权限）就用路径当键，宁可少复用 */
	}
	const cached = VERSION_CACHE.get(stamp);
	if (cached !== undefined) return cached;
	const result = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 10_000, env });
	const version = (`${result.stdout ?? ""}${result.stderr ?? ""}`.trim().split(/\r?\n/)[0] ?? "").trim();
	// 探测失败（空串）不写缓存：否则一次临时失败会锁死整个会话
	if (version) VERSION_CACHE.set(stamp, version);
	return version;
}

/** 测试用：清空版本缓存，避免用例之间互相影响。 */
export function resetCliVersionCache(): void {
	VERSION_CACHE.clear();
}

/**
 * 故意传一个不可能合法的档位，从 CLI 自己的报错里读出合法集合。
 * 这一步发生在参数解析阶段：不会发起推理、不花额度（实测 qoder 秒回）。
 */
export function probeQoderEfforts(bin: string, configDir?: string, env?: NodeJS.ProcessEnv): string[] {
	const dir = configDir ? expandHome(configDir) : undefined;
	const args = [...(dir ? ["--config-dir", dir] : []), "-p", "--tools", "", "--reasoning-effort", "__probe__", "x"];
	const result = spawnSync(bin, args, { encoding: "utf8", timeout: 20_000, env });
	const listed = `${result.stdout ?? ""}${result.stderr ?? ""}`.match(/Valid values are:\s*(.+)/)?.[1];
	if (!listed) return [];
	// 真实 CLI 的文案以句号结尾（"…, ultracode."）：去掉尾随标点，否则最后一个值永远匹配不上
	return [
		...new Set(
			listed
				.split(/[,\s]+/)
				.map((value) => value.replace(/[.,;]+$/, "").trim())
				.filter(Boolean),
		),
	];
}

/** 账户维度必须进 key：企业档位不同账户看到的模型不同 */
export function catalogKey(agent: string, configDir?: string): string {
	// 展开 ~ 后作键：否则 "~/a" 与 "/home/u/a" 会存成两份缓存
	return `${agent}:${configDir ? expandHome(configDir) : "default"}`;
}

/**
 * 取能力快照：命中缓存就不起子进程；版本号变了自动重探（CLI 升级后模型线通常跟着变）。
 * `resolve` 只在未命中时调用——两个探测都要付一次进程启动，别在命中路径上白跑。
 */

/**
 * Bailian (百炼 Token Plan / Model Studio) 的本地模型元数据：
 * ~/.codex/model-catalog.local.json。用户在 Bailian 文档指导下手动配置后，
 * codex -m <model> 才能切换。我们的模型选择框也要能从这里读。
 *
 * 为什么不是唯一来源：当用户没用 Bailian 时，这个文件不存在（或为空），
 * 所以排在 cache.json 与 config.toml 之后，只做补充。
 */
function readLocalModels(): string[] {
	try {
		const raw = readFileSync(join(homedir(), ".codex", "model-catalog.local.json"), "utf8");
		const data = JSON.parse(raw);
		if (!data || !Array.isArray(data.models)) return [];
		return data.models.map((m: { slug?: string }) => m.slug).filter(Boolean) as string[];
	} catch {
		return [];
	}
}

export function catalogFor(key: string, bin: string, resolve: () => Partial<ModelCatalog>, env?: NodeJS.ProcessEnv): ModelCatalog {
	const version = cliVersion(bin, env);
	const cache = readCache();
	const entry = cache[key];
	// 版本不同就只重探 models/efforts；unavailable 属于账户而非 CLI 版本，仍须从 entry 保留
	const hit = entry?.version === version ? entry : undefined;
	let live: Partial<ModelCatalog> | undefined;
	const discover = () => (live ??= resolve());
	// **空结果不进缓存**：探测偶发失败（超时/未登录）被缓存住，会让选择框整整一个版本都空着
	const localModels = readLocalModels();
	const discovered = (hit?.models?.length ? hit.models : (discover().models ?? [])).slice();
	// Bailian 的本地模型元数据不覆盖 cache/CLI 探测结果，只追加两者都没有的
	for (const lm of localModels) if (!discovered.includes(lm)) discovered.push(lm);
	const models = discovered;
	const efforts = hit?.efforts?.length ? hit.efforts : (discover().efforts ?? []);
	// 逐字段合并：某一项这次没探到时保留缓存里的另一项，不整条覆盖（也绝不写入空值）
	const merged = { models: models.length ? models : (hit?.models ?? []), efforts: efforts.length ? efforts : (hit?.efforts ?? []) };
	const changed = merged.models.length !== (hit?.models?.length ?? 0) || merged.efforts.length !== (hit?.efforts?.length ?? 0);
	if (changed && (merged.models.length || merged.efforts.length)) {
		writeCache({ ...cache, [key]: { ...merged, version, ...(entry?.unavailable ? { unavailable: entry.unavailable } : {}) } });
	}
	return merged;
}

/** `~/x` 必须展开再交给 CLI，否则 CLI 会在当前目录建一个字面量 `~` 目录（实测踩过） */
export function expandHome(path: string): string {
	return path.replace(/^~(?=\/|$)/, homedir());
}

/**
 * 校验档位：`known=false` 表示没能从 CLI 拿到合法集合，此时放行（调用方给警告）——
 * 拦住用户写一个"我们没探测到但 CLI 其实支持"的值，比让 CLI 自己报错更糟。
 */
export function checkEffort(allowed: string[], effort: string): { ok: boolean; known: boolean } {
	return { ok: allowed.length === 0 || allowed.includes(effort), known: allowed.length > 0 };
}

/**
 * 记下"服务器明确拒绝这个模型"：`model_not_in_accessible_catalog` 是**账号套餐级**的，
 * CLI 的 model 列表里照样有它，所以只能靠真实失败来学。下次选择框不再把它摆在前面当可用项。
 */
export function markModelUnavailable(agent: string, configDir: string | undefined, model: string, reason: string): void {
	const key = catalogKey(agent, configDir);
	const cache = readCache();
	const entry = cache[key] ?? { models: [], efforts: [], version: cliVersion(agent, process.env) };
	cache[key] = { ...entry, unavailable: { ...(entry.unavailable ?? {}), [model]: reason.slice(0, 160) } };
	writeCache(cache);
}

/** 读本地学到的"不可用模型"表，用于选择框过滤与提示 */
export function unavailableModels(agent: string, configDir?: string): Record<string, string> {
	return readCache()[catalogKey(agent, configDir)]?.unavailable ?? {};
}

/** 换套餐 / 改配置后想强制重探时用它 */
export function clearCatalogCache(): void {
	writeCache({});
}

/**
 * 只读缓存，**不探测**：给"每轮都要生成的提示词"用。
 *
 * 探测要起子进程（qoder `--list-models` 实测 ~4s），放进每轮提示词构建等于把回合拖慢；
 * 而缓存由 `/agent model` 的选择框负责填充（用户点一次就有）。空缓存就返回空，调用方写"未知"。
 */
export function cachedCatalog(key: string): ModelCatalog {
	const entry = readCache()[key];
	return { models: entry?.models ?? [], efforts: entry?.efforts ?? [] };
}

/**
 * 只读缓存里的版本，**不探测**（G15 用）。
 *
 * 为什么不能直接调 `cliVersion()`：它会 spawn 一次 `--version`。派发路径上再多起一个进程，
 * 既加延迟也会被测试的假 CLI 记成一次额外调用（实测把三条编排用例打红）。
 * 版本本来只在"能力探测"时才需要——探测过就有，没探测过就不写，回执里宁可缺字段也不编造。
 */
export function cachedCliVersion(bin: string): string | undefined {
	try {
		const stat = statSync(bin, { bigint: true });
		return VERSION_CACHE.get(`${bin}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}:${stat.size}`) || undefined;
	} catch {
		return undefined;
	}
}
