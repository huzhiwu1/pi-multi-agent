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
import { describeAccount, maskToken, PAT_SHAPE, promptPat } from "./account-config.js";
import { resolveSdkFromRoot } from "../core/sdk-install.js";
import { runSetupMenu } from "./setup-menu.js";
import type { CheckedAgentProfile } from "../core/agents-config.js";

const usage = "/agent-setup [codex|qoder-cn] [--check | --pat <token> | --profile <名> | --exec-fallback]";

/**
 * 探测上下文：profile 解析 + 合并 profile.env 后探测。
 * 解析按 defaults.<agent>——探测对象必须是"真正会被派发的那个 profile"，
 * 否则 /agent-setup 名义上检查 qoder-cn，实际 qoder-fe 的 configDir / env.PAT 全被忽略。
 */
function createProbe(config: CheckedAgentsConfig, override?: string) {
	const profileNameFor = (entry: ProviderDescriptor) => {
		// 显式指定的账户优先：配第二个账户时不能靠改默认账户来"骗"探测（会顺带改掉派发对象）
		const forced = override && config.profiles?.[override]?.agent === entry.agent ? override : undefined;
		if (forced) return forced;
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
	// 回填 label：写一次 PAT 就把"这个 profile 是谁"固定下来，以后列表不用再问 CLI
	const who = target?.label ? "" : describeAccount(provider, target ?? {});
	try {
		saveAgentsConfig({
			...config,
			profiles: {
				...config.profiles,
				[name]: {
					agent: provider.agent,
					...target,
					...(who ? { label: who.split(" · ")[0] } : {}),
					env: { ...target?.env, QODERCN_PERSONAL_ACCESS_TOKEN: token },
				},
			},
			defaults: { [provider.agent]: name, ...config.defaults },
		});
		return true;
	} catch {
		return false;
	}
}

type SetupMode = "check" | "prompt" | "pat" | "exec-fallback";
type ParsedArgs = { provider?: ProviderDescriptor; mode: SetupMode; patToken?: string; profileName?: string; error?: string };

/** 参数不合法时只回 usage：把判断集中在这里，避免 handler 里堆满 if */
function parseArgs(args: string): ParsedArgs {
	const words = args.trim().split(/\s+/).filter(Boolean);
	// 裸 /agent-setup 与 /agent-setup --check 都是看状态表
	if (!words.length || (words.length === 1 && words[0] === "--check")) return { mode: "check" };
	const provider = PROVIDERS.find((entry) => entry.id === words[0]);
	if (!provider) return { mode: "check", error: usage };
	const rest = words.slice(1);
	let mode: SetupMode = "prompt";
	let patToken: string | undefined;
	let profileName: string | undefined;
	for (let index = 0; index < rest.length; index += 1) {
		const token = rest[index];
		const value = rest[index + 1];
		if (token === "--check") mode = "check";
		else if (token === "--exec-fallback") mode = "exec-fallback";
		else if (token === "--pat" && value) {
			mode = "pat";
			patToken = value;
			index += 1;
		} else if (token === "--profile" && value) {
			profileName = value;
			index += 1;
		} else return { mode: "check", error: usage };
	}
	// 不校验前缀（国际版/企业版前缀不同），但太短的串几乎肯定是粘错了东西
	if (patToken && !PAT_SHAPE.test(patToken)) return { mode, error: "PAT 形状不对（应为一长串，形如 pt-…），请重新复制。" };
	return { provider, mode, patToken, profileName };
}

type Probe = ReturnType<typeof createProbe>;

/** 状态表：安装 / 登录 / 认证来源 / 模型数 / 健康 —— 缺哪列用户就得靠猜 */
function renderStatus(
	provider: ProviderDescriptor | undefined,
	probe: Probe["probe"],
	profileFor: Probe["profileFor"],
	profileNameFor: Probe["profileNameFor"],
): string {
	const rows = (provider ? [provider] : PROVIDERS).map((entry) => {
		const { options, healthy, loggedIn, auth } = probe(entry);
		const installed = healthy || execOk(options.bin);
		// Qoder model discovery may need account access even though the version probe does not.
		const count = healthy && loggedIn ? entry.discoverModels(options).length : "—";
		const limited = profileFor(entry)?.loginSkipped === true ? " · 能力受限：未登录" : "";
		// 行尾点名探测的是哪个 profile：多账户机子上"qoder-cn 已就绪"回答不了"哪个账户就绪"
		const account = profileFor(entry);
		const who = account?.label ?? "";
		const scope = ` · 账户=${account ? `${profileNameFor(entry)}${who ? ` ${who}` : ""}` : "未注册"}`;
		// SDK 装没装决定能不能走常驻传输（app-server 是 codex CLI 自带，不需要额外包）
		const sdk = entry.agent === "codex" ? "app-server 内置" : resolveSdkFromRoot("qoder") ? "已装" : "未装（菜单可装）";
		const sdkText = ` · SDK=${sdk}`;
		return `${entry.id} | ${installed ? "是" : "未确认"} | ${loggedIn ? "是" : "未就绪"} | ${auth} | ${count} | ${healthy ? "通过" : "未通过"}${limited}${scope}${sdkText}`;
	});
	return ["Provider | 安装 | 登录 | 认证来源 | 模型数 | 健康", ...rows].join("\n");
}

/** 落盘 + 回执文案。写入失败不能静默，否则用户以为配好了，派发时才报未登录 */
function registerProfile(
	config: CheckedAgentsConfig,
	provider: ProviderDescriptor,
	name: string,
	previous: CheckedAgentProfile | undefined,
	{ bin, models, fallback }: { bin: string; models: string[]; fallback: boolean },
): { message: string; level: "info" | "warning" | "error" } {
	const profile: CheckedAgentProfile = {
		agent: provider.agent,
		...previous,
		bin: previous?.bin ?? bin,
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
			profiles: { ...config.profiles, [name]: profile },
			defaults: { [provider.agent]: name, ...config.defaults },
		});
	} catch {
		return { message: "写入 agents.json 失败，请检查 Pi 配置目录权限。", level: "error" };
	}
	return {
		message: fallback
			? `${provider.id} 已保存 exec。能力受限：未登录（/agent-setup 可修复）`
			: `${provider.id} 已保存，默认模型：${profile.model ?? "CLI 默认"}。下一步运行 /agent-transport 或直接派发。`,
		level: fallback ? "warning" : "info",
	};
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
			const { provider, mode, patToken, profileName } = parsed;
			const { config, errors } = checkAgentsConfig();
			if (errors.length) return ctx.ui.notify("请先修复 agents.json，再运行 /agent-setup。", "warning");

			const probeCtx = createProbe(config, profileName);

			// 无参数 + 有 UI：进菜单。状态表是菜单第一项，命令式 --check 留给脚本与 CI。
			if (!provider && mode === "check" && ctx.hasUI) {
				const qoder = PROVIDERS.find((entry) => entry.agent === "qoder");
				if (!qoder)
					return ctx.ui.notify(renderStatus(undefined, probeCtx.probe, probeCtx.profileFor, probeCtx.profileNameFor), "info");
				const result = await runSetupMenu({
					ctx,
					provider: qoder,
					statusText: () => renderStatus(undefined, probeCtx.probe, probeCtx.profileFor, probeCtx.profileNameFor),
					persistPat: (name, token) => persistPat(config, qoder, name, token),
				});
				return ctx.ui.notify(result ?? "已取消，未改动任何配置。", "info");
			}

			// 显式指定的账户必须已注册：拼错名字就写成新 profile，等于悄悄建了个没人用的账户
			if (profileName && config.profiles?.[profileName]?.agent !== provider!.agent) {
				return ctx.ui.notify(
					`没有 ${provider!.agent} 账户 "${profileName}"；先 /agent-profile add ${profileName} ${provider!.agent} 或用 /agent-profile list 看已有账户。`,
					"warning",
				);
			}
			const { profileNameFor, profileFor, probe } = probeCtx;
			if (!provider || mode === "check") {
				return ctx.ui.notify(renderStatus(provider, probe, profileFor, profileNameFor), "info");
			}

			const previous = profileFor(provider);
			if (previous && previous.agent !== provider.agent) {
				return ctx.ui.notify(`profile ${provider.id} 属于 ${previous.agent}，请先处理同名 profile。`, "warning");
			}

			const commitPat = (name: string, token: string): boolean => {
				// 身份照 CLI 自报的姓名/邮箱显示：只回一个 profile 名，用户没法确认给对了账户
				const who = describeAccount(provider, config.profiles?.[name] ?? {});
				if (!persistPat(config, provider, name, token)) {
					ctx.ui.notify("写入 agents.json 失败，请检查 Pi 配置目录权限。", "error");
					return false;
				}
				ctx.ui.notify(
					`已把 PAT（${maskToken(token)}）持久写入 ${name}.env${who ? `（${who}）` : ""}，下一次派发即生效；\n复核：/agent-setup ${provider.id} --profile ${name} --check`,
					"info",
				);
				return true;
			};
			if (patToken) {
				commitPat(profileNameFor(provider), patToken);
				return;
			}
			const fallback = mode === "exec-fallback";
			const { options, healthy, loggedIn } = probe(provider);
			// 显式指了账户时即使它已认证也允许重贴：换 PAT（吊销重发）不用先清空配置
			if (!fallback && (!loggedIn || Boolean(profileName)) && ctx.hasUI && provider.loginKind === "pat") {
				// 没有登录态时先弹框：只留长串说明的话，用户很难照做
				const picked = await promptPat(ctx, provider, config, profileNameFor(provider), Boolean(profileName));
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
			const saved = registerProfile(config, provider, profileNameFor(provider), previous, {
				bin: options.bin,
				models,
				fallback,
			});
			ctx.ui.notify(saved.message, saved.level);
		},
	});
}
