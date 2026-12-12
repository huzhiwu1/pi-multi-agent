/**
 * `/agent setup` 无参数时的主菜单：把「配账户 / 加账户 / 切默认 / 改模型 / 改传输」收进一个入口。
 *
 * 为什么要有它：命令式用法（`/agent setup qoder-cn --profile qoder-be`、
 * `/agent profile add ... --config-dir ...`、`/agent model ...`）各管一摊，
 * 新用户得先读文档才知道敲哪条、参数顺序是什么。菜单只要求"选一项"。
 *
 * 边界：
 *  - 既有命令式语法全部保留（脚本、测试、CI 依赖它），菜单只是并列入口；
 *  - 每个动作开始都重新 `loadAgentsConfig()`，上一个动作写过盘也不会用到脏快照；
 *  - 任何一步 Esc 都返回 undefined 且不写盘（半套配置比不改更糟）。
 */
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { identityText, readAccountIdentity } from "../core/account.js";
import { expandHome } from "../core/model-catalog.js";
import { type CheckedAgentProfile, loadAgentsConfig, resolveBin, saveAgentsConfig } from "../core/agents-config.js";
import type { ProviderDescriptor } from "../core/providers.js";
import { describeAccount, maskToken, type PromptCtx, promptPat } from "./account-config.js";
import { installSdk, resolveSdkFromRoot, SDK_PACKAGES, type SdkAgent } from "../core/sdk-install.js";
import { runModelFlow } from "./model-flow.js";
import { BACK_TO_MENU, selectStep } from "./step-nav.js";

export type SetupMenuDeps = {
	ctx: PromptCtx;
	provider: ProviderDescriptor;
	/** 状态表文本由命令层生成：菜单不重复实现探测 */
	statusText: () => string;
	/** 写 PAT 到某个 profile；失败（权限/IO）返回 false */
	persistPat: (name: string, token: string) => boolean;
	/** 测试注入点：默认扫 ~/.qoder-cn 与 ~/.qoder-cn-profiles/* */
	scanDirs?: () => { dir: string; name: string }[];
};

type Config = ReturnType<typeof loadAgentsConfig>;
/** 子流程可以"回到主菜单"（BACK_TO_MENU），只有最外层 Esc 才是彻底取消 */
type MenuResult = typeof BACK_TO_MENU;

/** 真实布局：默认账户在 ~/.qoder-cn，多账户在 ~/.qoder-cn-profiles/<名>；有 .auth/user 才算登录过 */
function scanQoderDirs(): { dir: string; name: string }[] {
	const home = homedir();
	const found: { dir: string; name: string }[] = [];
	if (existsSync(join(home, ".qoder-cn/.auth/user"))) found.push({ dir: join(home, ".qoder-cn"), name: "qoder-fe" });
	try {
		for (const entry of readdirSync(join(home, ".qoder-cn-profiles")) as string[]) {
			const dir = join(home, ".qoder-cn-profiles", entry);
			if (existsSync(join(dir, ".auth/user"))) found.push({ dir, name: `qoder-${entry}` });
		}
	} catch {
		/* 家机没有这个布局 */
	}
	return found;
}

/** 目录名 → profile 名：`~/.qoder-cn-profiles/agent` → qoder-agent，`~/my-qoder` → qoder-my-qoder */
function deriveName(dir: string): string {
	const base = basename(dir).replace(/^\./, "");
	return base.startsWith("qoder") ? base : `qoder-${base}`;
}

function accountLabel(config: Config, provider: ProviderDescriptor, name: string): string {
	const profile = config.profiles?.[name];
	const who = profile?.label ?? (profile ? describeAccount(provider, profile) : "");
	const current = profile?.model ? `${profile.model}${profile.effort ? `/${profile.effort}` : ""}` : "CLI 默认";
	return `${name}${who ? ` · ${who}` : ""} · ${current}`;
}

/** 选项列表 → 命中的下标；Esc（undefined）或找不到都返回 -1，调用方据此取消 */
function indexOf(options: string[], picked: string | undefined): number {
	return picked === undefined ? -1 : options.indexOf(picked);
}

/** 存一个新账户；同名已存在时视为覆盖目录，不动其它字段 */
function saveAccount(name: string, dir: string, provider: ProviderDescriptor): string {
	const config = loadAgentsConfig();
	const profiles = config.profiles ?? {};
	const previous: CheckedAgentProfile | undefined = profiles[name];
	// 探测走展开后的绝对路径：把 "~/x" 原样交给 CLI 会让它在当前目录建字面量 ~ 目录
	const who = identityText(readAccountIdentity(resolveBin(provider.agent) ?? provider.bin, expandHome(dir)));
	// 覆盖已存在的同名账户时保留它原有的字段（model/effort/label），只改目录
	const profile: CheckedAgentProfile = {
		...previous,
		agent: provider.agent,
		configDir: dir,
		...(who ? { label: who.split(" · ")[0] } : {}),
	};
	saveAgentsConfig({
		...config,
		profiles: { ...profiles, [name]: profile },
		defaults: { [provider.agent]: name, ...config.defaults },
	});
	return `${name} 已添加${who ? `（${who}）` : ""}，目录 ${dir}`;
}

async function setupAccountPat({ ctx, provider, persistPat }: SetupMenuDeps): Promise<string | MenuResult> {
	const config = loadAgentsConfig();
	const names = Object.keys(config.profiles ?? {}).filter((name) => config.profiles?.[name]?.agent === provider.agent);
	if (!names.length) return "还没有账户：先选「添加账户」再配 PAT。";
	const labels = names.map((name) => accountLabel(config, provider, name));

	// 两步：选账户 → 粘 token。token 步退回可以重选账户，账户步退回回到主菜单
	for (;;) {
		const picked = await selectStep(ctx, "给哪个账户配 PAT？", labels);
		if (picked.kind === "back") return BACK_TO_MENU;
		const name = names[labels.indexOf(picked.value)];
		const asked = await promptPat(ctx, provider, config, name, true);
		if (!asked) continue;
		if (!persistPat(asked.name, asked.token)) return "写入 agents.json 失败，请检查 Pi 配置目录权限。";
		const who = describeAccount(provider, config.profiles?.[asked.name] ?? {});
		return `已把 PAT（${maskToken(asked.token)}）持久写入 ${asked.name}.env${who ? `（${who}）` : ""}，下一次派发即生效。`;
	}
}

function setupAccountScan({ ctx, provider, scanDirs }: SetupMenuDeps): Promise<string | undefined> {
	return (async () => {
		const known = new Set(Object.values(loadAgentsConfig().profiles ?? {}).map((profile) => profile.configDir));
		const fresh = (scanDirs ?? scanQoderDirs)().filter((entry) => !known.has(entry.dir));
		if (!fresh.length) return "没扫到新的已登录目录（都注册过了，或还没人登录过）。";
		const labels = fresh.map((entry) => `${entry.name}  ${entry.dir}`);
		const index = indexOf(labels, await ctx.ui.select("扫描到这些未注册的已登录目录：", labels));
		if (index < 0) return undefined;
		return `${saveAccount(fresh[index].name, fresh[index].dir, provider)}。接着可选「配 PAT」给它上凭据。`;
	})();
}

function setupAccountManual({ ctx, provider }: SetupMenuDeps): Promise<string | undefined> {
	return (async () => {
		const dir = (await ctx.ui.input("账户目录（configDir），例如 ~/.qoder-cn-b", "~/.qoder-cn-b"))?.trim();
		if (!dir) return undefined;
		const expanded = expandHome(dir);
		const added = saveAccount(deriveName(expanded), dir, provider);
		// 只加了目录但没有登录态时明确说出来：否则下一次派发才报"未登录"
		const loginHint = existsSync(join(expanded, ".auth/user")) ? "" : "（该目录还没有本地登录态：配 PAT 或先 qoderclicn login）";
		return `${added}${loginHint}。接着可选「配 PAT」给它上凭据。`;
	})();
}

function setupDefault({ ctx, provider }: SetupMenuDeps): Promise<string | undefined> {
	return (async () => {
		const config = loadAgentsConfig();
		const names = Object.keys(config.profiles ?? {});
		if (!names.length) return "没有可切换的账户。";
		// 默认账户按 agent 分开记：切 qoder 不该顺手把 codex 的默认也换掉
		const labels = names.map((name) => {
			const profile = config.profiles?.[name];
			if (!profile) return name;
			return `${profile.agent} · ${accountLabel(config, provider, name)}${config.defaults?.[profile.agent] === name ? "（当前默认）" : ""}`;
		});
		const index = indexOf(labels, await ctx.ui.select("把哪个账户设为默认？", labels));
		if (index < 0) return undefined;
		const name = names[index];
		const agent = config.profiles?.[name]?.agent;
		if (!agent) return undefined;
		saveAgentsConfig({ ...config, defaults: { ...config.defaults, [agent]: name } });
		return `默认 ${agent} 账户已切换为 ${name}（之后 delegate 不传 profile 就用它）。`;
	})();
}

async function setupTransport({ ctx }: SetupMenuDeps): Promise<string | MenuResult> {
	const config = loadAgentsConfig();
	const names = Object.keys(config.profiles ?? {});
	if (!names.length) return "没有可配置的账户。";
	const labels = names.map((name) => {
		const transport = (config.profiles?.[name] as { transport?: string } | undefined)?.transport ?? "auto";
		return `${name} · 当前 ${transport}`;
	});

	for (;;) {
		const picked = await selectStep(ctx, "改哪个账户的传输？", labels);
		if (picked.kind === "back") return BACK_TO_MENU;
		const name = names[labels.indexOf(picked.value)];
		const transports =
			config.profiles?.[name]?.agent === "qoder"
				? ["sdk-qoder（Qoder 常驻 SDK）", "auto（不写偏好）"]
				: ["app-server（Codex 常驻协议）", "auto（不写偏好）"];
		const mode = await selectStep(ctx, `把 ${name} 的传输设为：`, transports);
		if (mode.kind === "back") continue;
		const value = mode.value.split("（")[0];
		const profile = config.profiles?.[name] as { transport?: string } | undefined;
		if (!profile) return "没有可配置的账户。";
		if (value === "auto") delete profile.transport;
		else profile.transport = value;
		saveAgentsConfig(config);
		return `${name}: transport 已设为 ${value}（下一次派发生效）。`;
	}
}

/** 协议传输（sdk-*）需要官方 SDK；没装时在这里一条命令装上，省得用户自己找包名 */
async function setupInstallSdk({ ctx }: SetupMenuDeps): Promise<string | MenuResult> {
	const picked = await selectStep(ctx, "安装哪个 SDK？（装到 ~/.pi/agent/sdk，不改进你的仓库）", [
		"qoder（@qoder-ai/qoder-agent-sdk）",
		"codex（@openai/codex-sdk）",
		"两个都装",
	]);
	if (picked.kind === "back") return BACK_TO_MENU;
	const targets: SdkAgent[] = picked.value.startsWith("qoder")
		? ["qoder"]
		: picked.value.startsWith("codex")
			? ["codex"]
			: ["qoder", "codex"];
	const lines: string[] = [];
	for (const agent of targets) {
		// 已经装过就不重复装（用户自己装在裸导入能解析到的位置也算装上）
		if (resolveSdkFromRoot(agent)) {
			lines.push(`${agent}: 已安装（${SDK_PACKAGES[agent]}）`);
			continue;
		}
		const result = await installSdk(agent);
		lines.push(result.ok ? `${agent}: ${result.detail}` : `${agent}: 安装失败 — ${result.detail}`);
	}
	lines.push("安装后可用 /agent transport <profile> sdk 选择 SDK。");
	return lines.join("\n");
}

async function setupRemove({ ctx }: SetupMenuDeps): Promise<string | MenuResult> {
	const config = loadAgentsConfig();
	const names = Object.keys(config.profiles ?? {});
	if (!names.length) return "没有可删除的账户。";
	const picked = await selectStep(ctx, "删除哪个账户？（只删配置，不删目录与凭据）", names);
	if (picked.kind === "back") return BACK_TO_MENU;
	const name = picked.value;
	// 删除是不可逆的配置改动，二次确认；默认焦点放在"保留"上
	const confirm = await selectStep(ctx, `确认删除 ${name}？`, ["保留", "删除"]);
	if (confirm.kind === "back" || confirm.value !== "删除") return BACK_TO_MENU;
	const profiles = { ...config.profiles };
	const agent = profiles[name]?.agent;
	delete profiles[name];
	const defaults = { ...config.defaults };
	if (agent && defaults[agent] === name) delete defaults[agent];
	saveAgentsConfig({ ...config, profiles, defaults });
	return `已删除 ${name}（目录与凭据仍在磁盘上）。`;
}

/** 菜单项与实现的对应关系：顺序就是用户看到的顺序，改一处即可 */
const ACTIONS: { label: string; run: (deps: SetupMenuDeps) => Promise<string | MenuResult | undefined> | string }[] = [
	{ label: "查看状态（安装 / 登录 / 认证来源 / 模型数）", run: ({ statusText }) => statusText() },
	{ label: "配 PAT（粘贴一次，写进账户）", run: setupAccountPat },
	{ label: "添加账户（自动扫描已登录目录）", run: setupAccountScan },
	{ label: "添加账户（手动填目录）", run: setupAccountManual },
	{ label: "切换默认账户", run: setupDefault },
	{
		label: "改模型 / 思考强度",
		run: async ({ ctx }) => {
			const flow = await runModelFlow(ctx, loadAgentsConfig());
			// 模型流程里退回第一步 = 取消，落回菜单而不是结束整个交互
			return flow ? flow.message : BACK_TO_MENU;
		},
	},
	{ label: "改传输（exec / sdk / auto）", run: setupTransport },
	{ label: "安装 SDK", run: setupInstallSdk },
	{ label: "删除账户", run: setupRemove },
];

/**
 * 菜单本体：返回一行结果文案；undefined = 用户在主菜单按 Esc（彻底取消）。
 * 子流程按「返回上一步」退回主菜单时不会退出交互——否则选错账户只能整条重来。
 */
export async function runSetupMenu(deps: SetupMenuDeps): Promise<string | undefined> {
	const labels = ACTIONS.map((action) => action.label);
	for (;;) {
		const index = indexOf(labels, await deps.ctx.ui.select("多 agent 设置：要做哪件事？", labels));
		if (index < 0) return undefined;
		const result = await ACTIONS[index].run(deps);
		if (result !== BACK_TO_MENU) return result;
	}
}
