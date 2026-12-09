/**
 * Setup separates read-only probes from explicit profile registration.
 * Providers own credential detection, and agents-config owns persistence.
 * This command can guide login without collecting any input that might be a secret.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { binCache, checkAgentsConfig, execOk, resolveBin, saveAgentsConfig } from "../core/agents-config.js";
import { PROVIDERS, type ProviderDescriptor } from "../core/providers.js";

const usage = "/agent-setup [codex|qoder-cn] [--check | --exec-fallback]";

export function registerSetupCommand(pi: ExtensionAPI): void {
	pi.registerCommand("agent-setup", {
		description: `探测外部 agent 并引导登录：${usage}`,
		async handler(args, ctx) {
			const words = args.trim().split(/\s+/).filter(Boolean);
			const provider = PROVIDERS.find((entry) => entry.id === words[0]);
			const flag = provider ? words[1] : words[0];
			if (
				words.length > (provider ? 2 : 1) ||
				(flag !== undefined && flag !== "--check" && !(provider && flag === "--exec-fallback"))
			) {
				return ctx.ui.notify(usage, "warning");
			}
			const { config, errors } = checkAgentsConfig();
			if (errors.length) return ctx.ui.notify("请先修复 agents.json，再运行 /agent-setup。", "warning");

			const profileFor = (entry: ProviderDescriptor) => config.profiles?.[entry.id];
			const probe = (entry: ProviderDescriptor) => {
				const profile = profileFor(entry);
				// Rechecking must see a CLI installed since the last discovery, even in the same Pi session.
				binCache.delete(entry.agent);
				const bin = resolveBin(entry.agent, profile?.bin) ?? entry.bin;
				const configDir = profile?.configDir && resolve(profile.configDir.replace(/^~(?=\/|$)/, homedir()));
				const options = { bin, configDir };
				return { options, healthy: entry.healthCheck(options), loggedIn: entry.detectAuth(options) };
			};

			if (!provider || flag === "--check") {
				const rows = (provider ? [provider] : PROVIDERS).map((entry) => {
					const { options, healthy, loggedIn } = probe(entry);
					const installed = healthy || execOk(options.bin);
					// Qoder model discovery may need account access even though the version probe does not.
					const count = healthy && loggedIn ? entry.discoverModels(options).length : "—";
					const limited = profileFor(entry)?.loginSkipped === true ? " · 能力受限：未登录" : "";
					return `${entry.id} | ${installed ? "是" : "未确认"} | ${loggedIn ? "是" : "未就绪"} | ${count} | ${healthy ? "通过" : "未通过"}${limited}`;
				});
				return ctx.ui.notify(["Provider | 安装 | 登录 | 模型数 | 健康", ...rows].join("\n"), "info");
			}

			const previous = profileFor(provider);
			if (previous && previous.agent !== provider.agent) {
				return ctx.ui.notify(`profile ${provider.id} 属于 ${previous.agent}，请先处理同名 profile。`, "warning");
			}
			const fallback = flag === "--exec-fallback";
			const { options, healthy, loggedIn } = probe(provider);
			if (!fallback && !loggedIn) {
				return ctx.ui.notify(
					[...provider.loginHint, `如需跳过登录：/agent-setup ${provider.id} --exec-fallback`].join("\n"),
					"warning",
				);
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
					profiles: { ...config.profiles, [provider.id]: profile },
					defaults: { [provider.agent]: provider.id, ...config.defaults },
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
