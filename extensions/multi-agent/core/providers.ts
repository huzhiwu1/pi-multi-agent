/**
 * Provider probes keep credential handling outside profile persistence.
 * Setup consumes status and model IDs only, so tokens and CLI diagnostics
 * cannot accidentally become part of its output or saved configuration.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentName } from "./types.js";
import { catalogFor, catalogKey, type ModelCatalog, probeQoderEfforts } from "./model-catalog.js";

export type ProviderProbeOptions = {
	bin?: string;
	configDir?: string;
	home?: string;
	env?: NodeJS.ProcessEnv;
};

export interface ProviderDescriptor {
	id: "codex" | "qoder-cn";
	agent: AgentName;
	bin: string;
	loginKind: "oauth" | "pat";
	loginHint: readonly string[];
	detectAuth(options?: ProviderProbeOptions): boolean;
	/** 认证来源的一句话说明：同一个人可能有 PAT 与本地登录两套凭据，状态表要区分 */
	describeAuth?(options?: ProviderProbeOptions): string;
	discoverModels(options?: ProviderProbeOptions): string[];
	/** 该模型实际支持的思考强度（CLI 自己报的）；空数组表示"没有更好的来源，用通用档位" */
	effortsFor?(options: ProviderProbeOptions, model?: string): string[];
	/** 一次拿全（模型 + 强度）；有缓存的 provider 用它避免两次探测 */
	capabilities?(options: ProviderProbeOptions): ModelCatalog;
	healthCheck(options?: ProviderProbeOptions): boolean;
}

const AUTH_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * codex CLI 把服务端模型表缓存在 `<CODEX_HOME>/models_cache.json`（实测 0.173）。
 * 只读 config.toml 的话选择框里永远只有一个模型，用户只能手打模型名——
 * 而手打错一个字符不会报错，只会静默回落到默认模型。
 */
/** config.toml 根段的 model：这是 CLI 当前真正生效的那个模型 */
function codexConfiguredModel(home: string): string | undefined {
	try {
		// Only the root model applies by default. A named TOML profile may override it separately.
		const config = readFileSync(join(home, "config.toml"), "utf8");
		const root = config.split(/^\s*\[/m, 1)[0];
		return root.match(/^[ \t]*model[ \t]*=[ \t]*(["'])([^"'\r\n]+)\1[ \t]*(?:#.*)?$/m)?.[2];
	} catch {
		return undefined;
	}
}

function readCodexModelCache(home: string): { slug: string; efforts: string[] }[] {
	try {
		const raw = JSON.parse(readFileSync(join(home, "models_cache.json"), "utf8")) as {
			models?: { slug?: string; supported_reasoning_levels?: { effort?: string }[] }[];
		};
		return (raw.models ?? []).flatMap((entry) =>
			entry.slug
				? [
						{
							slug: entry.slug,
							efforts: (entry.supported_reasoning_levels ?? []).flatMap((level) => (level.effort ? [level.effort] : [])),
						},
					]
				: [],
		);
	} catch {
		return [];
	}
}

function codexHome(options: ProviderProbeOptions): string {
	return options.configDir || (options.env ?? process.env).CODEX_HOME || join(options.home ?? homedir(), ".codex");
}

function detectCodexAuth(options: ProviderProbeOptions = {}): boolean {
	try {
		// Metadata is enough for the freshness heuristic. Opening the file would expose credentials.
		const auth = statSync(join(codexHome(options), "auth.json"));
		return auth.isFile() && Date.now() - auth.mtimeMs <= AUTH_MAX_AGE_MS;
	} catch {
		return false;
	}
}

function cliOutput(bin: string, args: string[], env?: NodeJS.ProcessEnv): string | undefined {
	// Bound probes so a faulty executable cannot indefinitely block the Pi command.
	const result = spawnSync(bin, args, { encoding: "utf8", timeout: 5000, killSignal: "SIGKILL", env });
	return result.status === 0 ? result.stdout : undefined;
}

/**
 * qoder 有两套互不等价的凭据，混为一谈会让用户按错误的提示去修一个没坏的配置：
 * - PAT（`QODERCN_PERSONAL_ACCESS_TOKEN`，来自进程环境或 agents.json 的 profile.env）：SDK 传输唯一认的凭据
 * - `<configDir>/.auth/user`（`qoderclicn login` 写的本地登录态）：只有 exec 传输能用
 * 所以这里分开探测：能跑 ≠ 能跑 sdk。
 */
function qoderAuth(options: ProviderProbeOptions = {}): { pat?: string; cliLogin: boolean } {
	const env = options.env ?? process.env;
	const pat = [env.QODERCN_PERSONAL_ACCESS_TOKEN, env.QODER_PERSONAL_ACCESS_TOKEN].map((value) => value?.trim()).find((value) => value);
	const configDir = options.configDir || env.QODERCN_CONFIG_DIR || join(options.home ?? homedir(), ".qoder-cn");
	return { pat, cliLogin: existsSync(join(configDir, ".auth", "user")) };
}

function discoverQoderModels(options: ProviderProbeOptions = {}): string[] {
	const configArgs = options.configDir ? ["--config-dir", options.configDir] : [];
	const output = cliOutput(options.bin ?? "qoderclicn", [...configArgs, "--list-models"], options.env);
	// Free-form headings and diagnostics are unsuitable for persistence as model IDs.
	const modelLines = (output ?? "").split(/\r?\n/).flatMap((line) => {
		const model = line.match(/^\s*(?:[-*]\s+)?([\w][\w./-]*)(?:\s{2,}.*|\s+[-–—]\s+.*|\s*)$/)?.[1];
		return model && /[a-z]/i.test(model) ? [model] : [];
	});
	// `--list-models` 第一行是表头 MODEL（实测），当成模型名会让选择框凭空多一项
	return [...new Set(modelLines)].filter((model) => model !== "MODEL");
}

/**
 * qoder 的能力快照：模型来自 `--list-models`，强度来自"非法值报错里的合法集合"。
 * 两者都要付一次子进程，所以按 CLI 版本 + 账户 configDir 缓存（企业档位不同账户看到的模型可能不同）。
 */
function qoderCapabilities(options: ProviderProbeOptions = {}): ModelCatalog {
	const bin = options.bin ?? "qoderclicn";
	const configDir = options.configDir;
	return catalogFor(
		catalogKey("qoder", configDir),
		bin,
		() => ({ models: discoverQoderModels(options), efforts: probeQoderEfforts(bin, configDir, options.env) }),
		options.env,
	);
}

export const PROVIDERS: readonly ProviderDescriptor[] = [
	{
		id: "codex",
		agent: "codex",
		bin: "codex",
		loginKind: "oauth",
		loginHint: [
			"在终端运行 codex login，并在浏览器完成登录（`codex login status` 可查：本机已登录 ChatGPT）。",
			"登录只解决身份；**模型能不能用由账号套餐决定**：报 model_not_in_accessible_catalog 就说明该套餐不含这个模型，重新登录不会改变。",
			"遇到这种情况：换一个模型（/agent model）或升级账号套餐；本机会把被拒的模型记下来，选择框里不再推荐。",
		],
		detectAuth: detectCodexAuth,
		discoverModels(options = {}) {
			const home = codexHome(options);
			// 默认模型排第一（它就是 CLI 当前生效的那个），其余按 CLI 缓存顺序
			const configured = codexConfiguredModel(home);
			const cached = readCodexModelCache(home).map((entry) => entry.slug);
			return [...new Set([...(configured ? [configured] : []), ...cached])];
		},
		effortsFor(options = {}, model) {
			const home = codexHome(options);
			const cached = readCodexModelCache(home);
			// 没指定模型时用"当前生效的模型"（config.toml），再退回缓存第一条：
			// 问"这个档位支不支持"必须落在某个具体模型上，否则返空的会让 UI 退回白名单
			const target = model ?? codexConfiguredModel(home) ?? cached[0]?.slug;
			return cached.find((entry) => entry.slug === target)?.efforts ?? [];
		},
		healthCheck: ({ bin = "codex", env } = {}) => cliOutput(bin, ["--version"], env) !== undefined,
	},
	{
		id: "qoder-cn",
		agent: "qoder",
		bin: "qoderclicn",
		loginKind: "pat",
		// 只给一条路：写进 agents.json。一次性 export 会随终端消失，用户复现不了也没法排障。
		loginHint: [
			"1) 建 PAT：https://qoder.cn/account/integrations → 生成后整串复制（形如 pt-…）。",
			"2) 回到交互里重跑 /agent setup qoder-cn，弹框直接粘进去（只回显掩码）。",
			"   脚本/CI 可用 /agent setup qoder-cn --pat pt-…（会进会话记录，慎用）。",
			"3) 写入位置是 agents.json 的 profile.env.QODERCN_PERSONAL_ACCESS_TOKEN，重启 Pi 也不用重配。",
			"4) 多账户：一账户一 profile（各自 configDir + 各自 env.PAT）。已有账户直接指名：",
			"   /agent setup qoder-cn --profile qoder-b（弹框粘该账户 PAT，不改默认账户）；",
			"   新账户先 /agent profile add qoder-b qoder --config-dir ~/.qoder-cn-b，",
			"   要换派发对象再 /agent profile use qoder-b。",
			"5) SDK 传输只认 PAT；qoderclicn login 的本地登录态只能跑 exec 传输。",
		],
		capabilities(options = {}) {
			return qoderCapabilities(options);
		},
		detectAuth: (options = {}) => {
			const { pat, cliLogin } = qoderAuth(options);
			return Boolean(pat) || cliLogin;
		},
		describeAuth(options = {}) {
			const { pat, cliLogin } = qoderAuth(options);
			if (pat) return "PAT";
			return cliLogin ? "本地登录（仅 exec）" : "未认证";
		},
		discoverModels: (options = {}) => qoderCapabilities(options).models,
		effortsFor: (options = {}) => qoderCapabilities(options).efforts,
		healthCheck: ({ bin = "qoderclicn", env } = {}) => cliOutput(bin, ["--version"], env) !== undefined,
	},
];
