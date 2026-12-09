/**
 * 档位路由：按**任务形态**决定用哪个模型/强度，而不是只看账户默认。
 *
 * 为什么需要：同一句"只回复一行"，qoder-be 10.7s/0.9cr、qoder-agent 101s/15.5cr——差别不在任务，
 * 在"这次该用轻档还是重档"根本没规则。这里把规则写进代码，不再依赖人在派单时手写 model/effort。
 *
 * 两条硬边界（都是产品决策，不是技术限制）：
 *   1. 只对 **trivial / deep** 两档动手，normal 保持用户配置——避免"我明明设了模型它却换了"。
 *   2. 可一键关闭（`/agent-route off` 或 `PI_AGENT_ROUTING=0`）：关掉之后完全按用户设置走。
 *
 * 模型是否真的可用由调用方传入的账户能力清单（catalogModels）校验：清单里没有就不换模型、
 * 只调强度——宁可变慢一点，也不要因为"目录里没这个模型"把整轮派发打掉。
 */
import type { AgentName } from "./types.js";

export type TaskTier = "trivial" | "normal" | "deep";

export interface RoutingChoice {
	model?: string;
	effort?: string;
}

export interface RoutingConfig {
	enabled?: boolean;
	trivial?: RoutingChoice;
	deep?: RoutingChoice;
}

export interface RoutingDecision {
	tier: TaskTier;
	applied: boolean;
	model?: string;
	effort?: string;
	reason: string;
}

/** 内置默认：只在"未显式配置"时使用；账号目录里没有该模型时会自动降级为"只调强度"。 */
const DEFAULTS: Record<AgentName, Record<"trivial" | "deep", RoutingChoice>> = {
	qoder: {
		trivial: { model: "Qwen3.8-Flash", effort: "low" },
		deep: { model: "DeepSeek-V4-Pro", effort: "high" },
	},
	codex: {
		trivial: { model: "gpt-6-luna", effort: "low" },
		deep: { model: "gpt-6.2-sol", effort: "high" },
	},
};

/**
 * 判据只用**结构化字段**（sandbox / files / planOnly），不读任务文字：
 * 读文字就要猜语义，猜错会把重任务降到轻档，比不路由更糟。
 */
export function classifyTier(spec: { sandbox?: string; files?: unknown[]; planOnly?: boolean }): TaskTier {
	if (spec.planOnly) return "deep";
	const files = spec.files?.length ?? 0;
	if (files >= 3) return "deep";
	if ((spec.sandbox ?? "workspace") === "read" && files === 0) return "trivial";
	return "normal";
}

export function routingEnabled(config?: RoutingConfig, env: NodeJS.ProcessEnv = process.env): boolean {
	const flag = (env.PI_AGENT_ROUTING ?? "").trim().toLowerCase();
	if (flag === "0" || flag === "off" || flag === "false") return false;
	if (flag === "1" || flag === "on" || flag === "true") return true;
	return config?.enabled !== false;
}

export function routeModel(input: {
	agent: AgentName;
	spec: { sandbox?: string; files?: unknown[]; planOnly?: boolean; model?: string; effort?: string };
	catalogModels?: string[];
	config?: RoutingConfig;
	env?: NodeJS.ProcessEnv;
}): RoutingDecision {
	const tier = classifyTier(input.spec);
	if (input.spec.model || input.spec.effort)
		return { tier, applied: false, reason: "任务里显式指定了模型/强度，路由不覆盖" };
	if (!routingEnabled(input.config, input.env)) return { tier, applied: false, reason: "路由已关闭（/agent-route off）" };
	if (tier === "normal") return { tier, applied: false, reason: "normal 档沿用账户配置" };

	const choice = input.config?.[tier] ?? DEFAULTS[input.agent][tier];
	const catalog = input.catalogModels?.filter(Boolean) ?? [];
	const modelUsable = !choice.model || catalog.length === 0 || catalog.includes(choice.model);
	const model = modelUsable ? choice.model : undefined;
	const effort = choice.effort;
	if (!model && !effort) return { tier, applied: false, reason: `${tier} 档没有可用的模型/强度` };
	return {
		tier,
		applied: true,
		...(model ? { model } : {}),
		...(effort ? { effort } : {}),
		reason: modelUsable ? `${tier} 档自动选型` : `${tier} 档：${choice.model} 不在该账户能力清单，只调强度`,
	};
}