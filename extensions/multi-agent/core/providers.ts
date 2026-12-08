/**
 * Provider probes keep credential handling outside profile persistence.
 * Setup consumes status and model IDs only, so tokens and CLI diagnostics
 * cannot accidentally become part of its output or saved configuration.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentName } from "./types.js";

type ProviderProbeOptions = {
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
	discoverModels(options?: ProviderProbeOptions): string[];
	healthCheck(options?: ProviderProbeOptions): boolean;
}

const AUTH_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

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

function discoverQoderModels(options: ProviderProbeOptions = {}): string[] {
	const configArgs = options.configDir ? ["--config-dir", options.configDir] : [];
	const output = cliOutput(options.bin ?? "qoderclicn", [...configArgs, "--list-models"], options.env);
	// Free-form headings and diagnostics are unsuitable for persistence as model IDs.
	const modelLines = (output ?? "").split(/\r?\n/).flatMap((line) => {
		const model = line.match(/^\s*(?:[-*]\s+)?([\w][\w./-]*)(?:\s{2,}.*|\s+[-–—]\s+.*|\s*)$/)?.[1];
		return model && /[a-z]/i.test(model) ? [model] : [];
	});
	return [...new Set(modelLines)];
}

export const PROVIDERS: readonly ProviderDescriptor[] = [
	{
		id: "codex",
		agent: "codex",
		bin: "codex",
		loginKind: "oauth",
		loginHint: ["在终端运行 codex login，并在浏览器完成登录。", "完成后回到 Pi 重跑 /agent-setup codex。"],
		detectAuth: detectCodexAuth,
		discoverModels(options = {}) {
			try {
				// Only the root model applies by default. A named TOML profile may override it separately.
				const config = readFileSync(join(codexHome(options), "config.toml"), "utf8");
				const root = config.split(/^\s*\[/m, 1)[0];
				const model = root.match(/^[ \t]*model[ \t]*=[ \t]*(["'])([^"'\r\n]+)\1[ \t]*(?:#.*)?$/m)?.[2];
				return model ? [model] : [];
			} catch {
				return [];
			}
		},
		healthCheck: ({ bin = "codex", env } = {}) => cliOutput(bin, ["--version"], env) !== undefined,
	},
	{
		id: "qoder-cn",
		agent: "qoder",
		bin: "qoderclicn",
		loginKind: "pat",
		loginHint: [
			"在 https://qoder.cn/account/integrations 创建 PAT。",
			"在启动 Pi 的终端设置 QODERCN_PERSONAL_ACCESS_TOKEN，再从该终端启动 Pi。",
			"本地 CLI 登录可运行 qoderclicn login。SDK 仍需要上述 PAT。",
		],
		detectAuth: ({ env = process.env } = {}) => Boolean(env.QODERCN_PERSONAL_ACCESS_TOKEN?.trim()),
		discoverModels: discoverQoderModels,
		healthCheck: ({ bin = "qoderclicn", env } = {}) => cliOutput(bin, ["--version"], env) !== undefined,
	},
];
