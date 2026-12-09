/**
 * Setup separates read-only probes from explicit profile registration.
 * Providers own credential detection, and agents-config owns persistence.
 * 凭据只走"写进 agents.json"这一条路：临时 export 会随终端一起消失，用户记不住也排不掉，
 * 因此本命令提供 --pat 一次性落盘，不再引导任何一次性方案。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { binCache, checkAgentsConfig, type CheckedAgentsConfig, execOk, resolveBin, saveAgentsConfig } from "../core/agents-config.js";
import { PROVIDERS, type ProviderDescriptor } from "../core/providers.js";
import type { CheckedAgentProfile } from "../core/agents-config.js";
import type { AgentsConfig } from "../core/types.js";

const usage = "/agent-setup [codex|qoder-cn] [--check | --pat <token> | --exec-fallback]";

/** 只回显尾部几位：确认"粘对了那份"够用，又不把整串密钥再打一遍进会话记录 */
function maskToken(token: string): string {
	return token.length <= 8 ? "***" : `${token.slice(0, 5)}…${token.slice(-4)}`;
}

const PAT_SHAPE = /^[A-Za-z0-9._-]{16,}$/;

type PromptCtx = {
	hasUI: boolean;
	ui: {
		select(title: string, options: string[]): Promise<string | undefined>;
		input(title: string, placeholder?: string): Promise<string | undefined>;
		notify(message: string, type?: "info" | "warning" | "error"): void;
	};
};

/**
 * 没有 PAT 时的主路径：弹框让用户粘一次，比教他"export 再重启 Pi"短得多。
 * 多账户时先问给哪个账户——写错 profile 等于把 A 的额度记到 B 头上，且派发会用错账户。
 */
async function promptPat(
	ctx: PromptCtx,
	provider: ProviderDescriptor,
	config: AgentsConfig,
	defaultName: string,
): Promise<{ name: string; token: string } | undefined> {
	const candidates = Object.entries(config.profiles ?? {}).filter(([, profile]) => profile.agent === provider.agent);
	let name = defaultName;
	if (candidates.length > 1) {
		const labels = candidates.map(
			([key, profile]) => `${key}${profile.label ? ` · ${profile.label}` : ""}${key === defaultName ? "（默认）" : ""}`,
		);
		const choice = await ctx.ui.select("给哪个账户配置 PAT？", labels);
		const index = choice === undefined ? -1 : labels.indexOf(choice);
		if (index < 0) return undefined;
		name = candidates[index][0];
	}
	// 输入框内容不进会话记录；终端上的输入回显是终端自己的，这里只保证之后的输出全走掩码。
	const token = (await ctx.ui.input(`粘贴 ${provider.id} 的 PAT（之后只显示掩码）`, "pt-…"))?.trim();
	if (!token) return undefined;
	if (!PAT_SHAPE.test(token)) {
		ctx.ui.notify("PAT 形状不对（应为一长串，形如 pt-…），请重新复制后重跑。", "warning");
		return undefined;
	}
	return { name, token };
}

/**
 * 探测上下文：profile 解析 + 合并 profile.env 后探测。
 * 解析按 defaults.<agent>——探测对象必须是"真正会被派发的那个 profile"，
 * 否则 /agent-setup 名义上检查 qoder-cn，实际 qoder-fe 的 configDir / env.PAT 全被忽略。
 */
function createProbe(config: CheckedAgentsConfig) {
	const profileNameFor = (entry: ProviderDescriptor) => {
		const preferred = config.defaults?.[entry.agent];
		return preferred && config.profiles?.[preferred] ? preferred : entry.id;
	};
	const profileFor = (entry: ProviderDescriptor) => config.profiles?.[profileNameFor(entry)];
	const probe = (entry: ProviderDescriptor) => {
		const profile = profileFor(entry);
		// Rechecking must see a CLI installed since the last discovery, even in the same Pi session.
		binCache.delete(entry.agent);
		const bin = resolveBin(entry.agent, profile?.bin) ?? entry.bin;
		const configDir = profile?.configDir && resolve(profile.configDir.replace(/^~(?=\/|$)/, homedir()));
		// profile.env 覆盖进程环境：agents.json 里写的那份 PAT 就是派发时生效的那份。
		// 不合并的话，落了盘的 PAT 在状态表里仍显示"未就绪"。
		const env = { ...process.env, ...profile?.env };
		const options = { bin, configDir, env };
		const auth = entry.describeAuth?.(options) ?? (entry.detectAuth(options) ? "已认证" : "未认证");
		return { options, healthy: entry.healthCheck(options), loggedIn: entry.detectAuth(options), auth };
	};
	return { profileNameFor, profileFor, probe };
}

/** PAT 写进 profile.env 是唯一生效路径（派发时由 orchestrator 注入），失败即视为没配 */
function persistPat(config: CheckedAgentsConfig, provider: ProviderDescriptor, name: string, token: string): boolean {
	const target: CheckedAgentProfile | undefined = config.profiles?.[name];
	try {
		saveAgentsConfig({
			...config,
			profiles: {
				...config.profiles,
				[name]: { agent: provider.agent, ...target, env: { ...target?.env, QODERCN_PERSONAL_ACCESS_TOKEN: token } },
			},
			defaults: { [provider.agent]: name, ...config.defaults },
		});
		return true;
	} catch {
		return false;
	}
}

type ParsedArgs = { provider?: ProviderDescriptor; flag?: string; patToken?: string; error?: string };

/** 参数不合法时只回 usage：把判断集中在这里，避免 handler 里堆满 if */
function parseArgs(args: string): ParsedArgs {
	const words = args.trim().split(/\s+/).filter(Boolean);
	const provider = PROVIDERS.find((entry) => entry.id === words[0]);
	const rest = provider ? words.slice(1) : words;
	const flag = rest[0];
	const accepted =
		flag === undefined ||
		flag === "--check" ||
		(Boolean(provider) && flag === "--exec-fallback" && rest.length === 1) ||
		(Boolean(provider) && flag === "--pat" && rest.length === 2);
	if (!accepted) return { error: usage };
	const patToken = flag === "--pat" ? rest[1] : undefined;
	// 不校验前缀（国际版/企业版前缀不同），但太短的串几乎肯定是粘错了东西
	if (patToken && !PAT_SHAPE.test(patToken)) return { error: "PAT 形状不对（应为一长串，形如 pt-…），请重新复制。" };
	return { provider, flag, patToken };
}

function loginHintText(provider: ProviderDescriptor): string {
	return [...provider.loginHint, `如需跳过登录：/agent-setup ${provider.id} --exec-fallback`].join("\n");
}

export function registerSetupCommand(pi: ExtensionAPI): void {
	pi.registerCommand("agent-setup", {
		description: `探测外部 agent 并引导登录：${usage}`,
		async handler(args, ctx) {
			const parsed = parseArgs(args);
			if (parsed.error) return ctx.ui.notify(parsed.error, "warning");
			const { provider, flag, patToken } = parsed;
			const { config, errors } = checkAgentsConfig();
			if (errors.length) return ctx.ui.notify("请先修复 agents.json，再运行 /agent-setup。", "warning");

			const { profileNameFor, profileFor, probe } = createProbe(config);
			if (!provider || flag === "--check") {
				const rows = (provider ? [provider] : PROVIDERS).map((entry) => {
					const { options, healthy, loggedIn, auth } = probe(entry);
					const installed = healthy || execOk(options.bin);
					// Qoder model discovery may need account access even though the version probe does not.
					const count = healthy && loggedIn ? entry.discoverModels(options).length : "—";
					const limited = profileFor(entry)?.loginSkipped === true ? " · 能力受限：未登录" : "";
					return `${entry.id} | ${installed ? "是" : "未确认"} | ${loggedIn ? "是" : "未就绪"} | ${auth} | ${count} | ${healthy ? "通过" : "未通过"}${limited}`;
				});
				return ctx.ui.notify(["Provider | 安装 | 登录 | 认证来源 | 模型数 | 健康", ...rows].join("\n"), "info");
			}

			const previous = profileFor(provider);
			if (previous && previous.agent !== provider.agent) {
				return ctx.ui.notify(`profile ${provider.id} 属于 ${previous.agent}，请先处理同名 profile。`, "warning");
			}

			const commitPat = (name: string, token: string): boolean => {
				if (!persistPat(config, provider, name, token)) {
					ctx.ui.notify("写入 agents.json 失败，请检查 Pi 配置目录权限。", "error");
					return false;
				}
				ctx.ui.notify(
					`已把 PAT（${maskToken(token)}）持久写入 ${name}.env，下一次派发即生效；\n复核：/agent-setup ${provider.id} --check`,
					"info",
				);
				return true;
			};
			if (patToken) {
				commitPat(profileNameFor(provider), patToken);
				return;
			}
			const fallback = flag === "--exec-fallback";
			const { options, healthy, loggedIn } = probe(provider);
			if (!fallback && !loggedIn && ctx.hasUI && provider.loginKind === "pat") {
				// 没有登录态时先弹框：只留长串说明的话，用户很难照做
				const picked = await promptPat(ctx, provider, config, profileNameFor(provider));
				if (!picked || !commitPat(picked.name, picked.token)) ctx.ui.notify(loginHintText(provider), "warning");
				return;
			}
			if (!fallback && !loggedIn) {
				return ctx.ui.notify(loginHintText(provider), "warning");
			}
			if (!fallback && !healthy) {
				return ctx.ui.notify(`请安装或修复 ${options.bin}，确认 --version 成功后重试。`, "warning");
			}
			const models = fallback ? [] : provider.discoverModels(options);
			const profile = {
				agent: provider.agent,
				...previous,
				bin: previous?.bin ?? options.bin,
				...(models.length
					? {
							models: { ...Object.fromEntries(models.map((model) => [model, { model }])), ...previous?.models },
							model: previous?.model ?? models[0],
						}
					: {}),
			};
			// Re-registration clears only the exec preference imposed by the explicit fallback.
			if (fallback) {
				profile.transport = "exec";
				profile.loginSkipped = true;
			} else if (profile.loginSkipped === true) {
				delete profile.loginSkipped;
				if (profile.transport === "exec") delete profile.transport;
			}
			try {
				saveAgentsConfig({
					...config,
					profiles: { ...config.profiles, [profileNameFor(provider)]: profile },
					defaults: { [provider.agent]: profileNameFor(provider), ...config.defaults },
				});
			} catch {
				return ctx.ui.notify("写入 agents.json 失败，请检查 Pi 配置目录权限。", "error");
			}
			ctx.ui.notify(
				fallback
					? `${provider.id} 已保存 exec。能力受限：未登录（/agent-setup 可修复）`
					: `${provider.id} 已保存，默认模型：${profile.model ?? "CLI 默认"}。下一步运行 /agent-transport 或直接派发。`,
				fallback ? "warning" : "info",
			);
		},
	});
}
