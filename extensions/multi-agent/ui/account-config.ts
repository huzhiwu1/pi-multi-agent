/**
 * 账户配置的共享零件：命令式入口（`/agent-setup ...`）和菜单式入口（`/agent-setup` 无参数）
 * 都要用同一套"问 PAT、认人、掩码"逻辑，放在这里避免两边各写一遍。
 *
 * 契约：本模块不写配置文件，只负责交互与身份解析；写盘由调用方（写失败的回执也在调用方）。
 */
import type { AgentsConfig } from "../core/types.js";
import { identityText, readAccountIdentity } from "../core/account.js";
import type { ProviderDescriptor } from "../core/providers.js";

export type PromptCtx = {
	hasUI: boolean;
	ui: {
		select(title: string, options: string[]): Promise<string | undefined>;
		input(title: string, placeholder?: string): Promise<string | undefined>;
		notify(message: string, type?: "info" | "warning" | "error"): void;
	};
};

/** 不校验前缀（国际版/企业版前缀不同），但太短的串几乎肯定是粘错了东西 */
export const PAT_SHAPE = /^[A-Za-z0-9._-]{16,}$/;

/** 只回显尾部几位：确认"粘对了那份"够用，又不把整串密钥再打一遍进会话记录 */
export function maskToken(token: string): string {
	return token.length <= 8 ? "***" : `${token.slice(0, 5)}…${token.slice(-4)}`;
}

/** 只有 qoder 系 CLI 提供可读身份；其它 provider 不花这次子进程 */
export function describeAccount(provider: ProviderDescriptor, profile: { bin?: string; configDir?: string }): string {
	if (provider.agent !== "qoder") return "";
	return identityText(readAccountIdentity(profile.bin ?? provider.bin, profile.configDir));
}

/**
 * 问 PAT：指名账户（explicit）时只问 token，不指名时先问给哪个账户。
 * 多账户必须让人选——写错 profile 等于把 A 的额度记到 B 头上，且派发会用错账户。
 */
export async function promptPat(
	ctx: PromptCtx,
	provider: ProviderDescriptor,
	config: AgentsConfig,
	defaultName: string,
	explicit: boolean,
): Promise<{ name: string; token: string } | undefined> {
	const candidates = Object.entries(config.profiles ?? {}).filter(([, profile]) => profile.agent === provider.agent);
	let name = defaultName;
	// 已经指名账户时不再问一遍：加第二个账户只要一条命令
	if (!explicit && candidates.length > 1) {
		// 带上 CLI 自报的姓名/邮箱：只知道 profile 名（qoder-agent）判断不出这是谁的账户
		const labels = candidates.map(([key, profile]) => {
			const who = profile.label ?? describeAccount(provider, profile);
			return `${key}${who ? ` · ${who}` : ""}${key === defaultName ? "（默认）" : ""}`;
		});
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
