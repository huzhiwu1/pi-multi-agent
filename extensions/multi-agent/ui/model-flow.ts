/**
 * `/agent-model` 的交互式选择流程：目标是让「给某个账户换模型/换强度」变成三次选择，
 * 而不是记住模型名（GLM-5.4 / DeepSeek-V4-Pro / Qwen3.8-Flash…）+ 记住 tier 名 + 记住语法。
 *
 * 边界：只负责交互与写盘，解析优先级仍归 `core/agents-config.ts`（profile 级 > agent 级 > env > CLI）。
 * 与 `ui/agent-commands.ts` 的契约：返回 {message, level}，由命令层统一 notify；返回 undefined 表示取消。
 *
 * 步进式循环（而不是一路 await 到底）是为了支持「上一步」：模型步可以退回账户步，
 * 强度步可以退回模型步——选错目标账户不该只能整条重来。
 */
import {
	type CheckedAgentsConfig,
	effortsForAgent,
	pickProfile,
	resolveBin,
	saveAgentModel,
	saveAgentsConfig,
} from "../core/agents-config.js";
import { type ProviderProbeOptions, PROVIDERS } from "../core/providers.js";
import { inputStep, selectStep } from "./step-nav.js";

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

/** 目标（profile 名或 agent 名）→ provider 与探测参数：模型/强度候选都来自 CLI 自己 */
function targetContext(
	cfg: CheckedAgentsConfig,
	target: string,
): { provider: ReturnType<typeof providerOf>; options: ProviderProbeOptions } {
	const provider = providerOf(cfg, target);
	const profile = cfg.profiles?.[target];
	const bin = profile?.bin ?? resolveBin(provider.agent) ?? provider.bin;
	return { provider, options: { bin, configDir: profile?.configDir, env: { ...process.env, ...profile?.env } } };
}

function providerOf(cfg: CheckedAgentsConfig, target: string) {
	const agent = cfg.profiles?.[target]?.agent ?? target;
	return PROVIDERS.find((entry) => entry.agent === agent) ?? PROVIDERS[0];
}

/** 强度候选：CLI 报了该模型支持的档位就用它（codex 有 ultra，qoder 没有），否则用通用白名单 */
function effortChoices(cfg: CheckedAgentsConfig, target: string, model?: string): string[] {
	const { provider, options } = targetContext(cfg, target);
	const fromCli = provider.effortsFor?.(options, model) ?? [];
	if (fromCli.length) return [...new Set(fromCli)];
	return effortsForAgent(provider.agent);
}

function saveChoice(cfg: CheckedAgentsConfig, target: string, model?: string, effort?: string): void {
	const profile = cfg.profiles?.[target];
	if (!profile) {
		saveAgentModel(target as "codex" | "qoder", { model: model ?? "", effort: effort ?? "" });
		return;
	}
	if (model) profile.model = model;
	else delete profile.model;
	if (effort) profile.effort = effort;
	else delete profile.effort;
	saveAgentsConfig(cfg);
}

function targetChoices(cfg: CheckedAgentsConfig): { labels: string[]; names: string[] } {
	const entries = Object.entries(cfg.profiles ?? {});
	return {
		labels: [
			...entries.map(
				([key, profile]) =>
					`${key}${profile.label ? ` · ${profile.label}` : ""} · 当前 ${profile.model ?? "CLI 默认"}${profile.effort ? `/${profile.effort}` : ""}`,
			),
			"codex · agent 级默认",
			"qoder · agent 级默认",
		],
		names: [...entries.map(([key]) => key), "codex", "qoder"],
	};
}

export async function runModelFlow(ctx: FlowCtx, cfg: CheckedAgentsConfig, target?: string): Promise<ModelFlowResult | undefined> {
	const choices = targetChoices(cfg);
	const picked = { target, model: undefined as string | undefined, effort: undefined as string | undefined };
	// 0 = 选目标账户，1 = 选模型，2 = 选强度；显式传了 target 就从第 1 步开始
	let step = target ? 1 : 0;

	while (step <= 2) {
		if (step === 0) {
			const result = await selectStep(ctx, "改谁的模型与思考强度？", choices.labels);
			if (result.kind === "back") return undefined; // 第一步再退 = 取消
			picked.target = choices.names[choices.labels.indexOf(result.value)];
			step = 1;
			continue;
		}
		const name = picked.target!;
		if (step === 1) {
			const models = targetContext(cfg, name).provider.discoverModels(targetContext(cfg, name).options);
			const result = await selectStep(ctx, `${name}：选模型（候选来自 CLI，共 ${models.length} 个）`, [UNSET, ...models, MANUAL]);
			if (result.kind === "back") {
				step = 0;
				continue;
			}
			if (result.value === MANUAL) {
				const typed = await inputStep(ctx, `输入 ${name} 的模型名`, models[0]);
				if (typed.kind === "back") continue; // 留在模型步重选
				picked.model = typed.value;
			} else {
				picked.model = result.value === UNSET ? undefined : result.value;
			}
			step = 2;
			continue;
		}
		const efforts = effortChoices(cfg, name, picked.model);
		const result = await selectStep(ctx, `${name}：选思考强度（候选来自 CLI）`, [UNSET, ...efforts]);
		if (result.kind === "back") {
			step = 1;
			continue;
		}
		picked.effort = result.value === UNSET ? undefined : result.value;
		step = 3;
	}

	saveChoice(cfg, picked.target!, picked.model, picked.effort);
	// 回显最终生效值：用户要确认"选完到底跑哪个模型"，而不是看自己刚选了什么
	const after = pickProfile(picked.target!).profile;
	return {
		message: `${picked.target} 已保存：model=${after.model ?? "未设（回落 agent 级/环境/CLI）"}${after.effort ? ` · effort=${after.effort}` : ""}`,
		level: "info",
	};
}
