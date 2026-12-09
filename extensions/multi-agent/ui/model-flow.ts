/**
 * `/agent-model` 的交互式选择流程：目标是让「给某个账户换模型/换强度」变成三次选择，
 * 而不是记住模型名（GLM-5.4 / DeepSeek-V4-Pro / Qwen3.8-Flash…）+ 记住 tier 名 + 记住语法。
 *
 * 边界：只负责交互与写盘，解析优先级仍归 `core/agents-config.ts`（profile 级 > agent 级 > env > CLI）。
 * 与 `ui/agent-commands.ts` 的契约：返回 {message, level}，由命令层统一 notify；返回 undefined 表示用户取消。
 */
import {
	type CheckedAgentsConfig,
	EFFORT_LEVELS,
	pickProfile,
	resolveBin,
	saveAgentModel,
	saveAgentsConfig,
} from "../core/agents-config.js";
import { PROVIDERS } from "../core/providers.js";

const UNSET = "（不设 · 回落下一层）";
const MANUAL = "✎ 手动输入模型名…";

type FlowCtx = {
	hasUI: boolean;
	ui: {
		select(title: string, options: string[]): Promise<string | undefined>;
		input(title: string, placeholder?: string): Promise<string | undefined>;
		notify(message: string, type?: "info" | "warning" | "error"): void;
	};
};

export type ModelFlowResult = { message: string; level: "info" | "warning" };

/** 模型候选来自 CLI 自己：写死名单迟早和 qoder 的模型线脱节 */
function modelChoices(cfg: CheckedAgentsConfig, target: string): string[] {
	const provider = PROVIDERS.find((entry) => entry.agent === (cfg.profiles?.[target]?.agent ?? target));
	if (!provider) return [];
	const profile = cfg.profiles?.[target];
	const bin = profile?.bin ?? resolveBin(provider.agent) ?? provider.bin;
	const env = { ...process.env, ...profile?.env };
	return provider.discoverModels({ bin, configDir: profile?.configDir, env });
}

function saveChoice(cfg: CheckedAgentsConfig, target: string, model?: string, effort?: string): CheckedAgentsConfig {
	const profile = cfg.profiles?.[target];
	if (!profile) {
		saveAgentModel(target as "codex" | "qoder", { model: model ?? "", effort: effort ?? "" });
		return cfg;
	}
	if (model) profile.model = model;
	else delete profile.model;
	if (effort) profile.effort = effort;
	else delete profile.effort;
	saveAgentsConfig(cfg);
	return cfg;
}

/**
 * `target` 为空时先问"改谁的档位"。
 * 取消（Esc）每一步都直接返回 undefined：半套配置比不改更糟。
 */
export async function runModelFlow(ctx: FlowCtx, cfg: CheckedAgentsConfig, target?: string): Promise<ModelFlowResult | undefined> {
	let name = target;
	if (!name) {
		const entries = Object.entries(cfg.profiles ?? {});
		const options = [
			...entries.map(
				([key, profile]) =>
					`${key}${profile.label ? ` · ${profile.label}` : ""} · 当前 ${profile.model ?? "CLI 默认"}${profile.effort ? `/${profile.effort}` : ""}`,
			),
			"codex · agent 级默认",
			"qoder · agent 级默认",
		];
		const picked = await ctx.ui.select("改谁的模型与思考强度？", options);
		const index = picked === undefined ? -1 : options.indexOf(picked);
		if (index < 0) return undefined;
		name = index < entries.length ? entries[index][0] : index === entries.length ? "codex" : "qoder";
	}

	const models = modelChoices(cfg, name);
	const modelPick = await ctx.ui.select(`${name}：选模型（候选来自 CLI --list-models，共 ${models.length} 个）`, [
		UNSET,
		...models,
		MANUAL,
	]);
	if (modelPick === undefined) return undefined;
	let model: string | undefined = modelPick === UNSET ? undefined : modelPick;
	if (modelPick === MANUAL) {
		const typed = (await ctx.ui.input(`输入 ${name} 的模型名`, "GLM-5.4"))?.trim();
		if (!typed) return undefined;
		model = typed;
	}

	const effortPick = await ctx.ui.select(`${name}：选思考强度`, [UNSET, ...EFFORT_LEVELS]);
	if (effortPick === undefined) return undefined;
	const effort = effortPick === UNSET ? undefined : effortPick;

	saveChoice(cfg, name, model, effort);
	// 回显最终生效值：用户要确认"选完到底跑哪个模型"，而不是看自己刚选了什么
	const after = pickProfile(name).profile;
	return {
		message: `${name} 已保存：model=${after.model ?? "未设（回落 agent 级/环境/CLI）"}${after.effort ? ` · effort=${after.effort}` : ""}`,
		level: "info",
	};
}
